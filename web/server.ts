/**
 * Server for the ledger view. It only reads the contract (no writes, nothing is signed with a key).
 *
 *   npm run web      # http://127.0.0.1:4300
 *
 * Whether an HSP payment was live or mock is told from the raw paymentRef text in the runs/*.jsonl logs
 * and in docs/live-receipts.txt (the receipts of the published live runs).
 * A record whose raw text is not found is shown as "unverified" (nothing is made up).
 */
import "dotenv/config";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { keccak256, toHex, type Address } from "viem";
import { IOU_STATUS_LABEL, Ledger, ZERO_ADDRESS, deployBlockOf, sameAddr } from "../agents/src/ledger.js";
import { publishedRefSources } from "../scripts/lib/receipts.js";
import { ledgerAbi } from "../agents/src/ledgerAbi.js";
import { jsonSafe } from "../agents/src/log.js";
import { AGGRESSIVE, CONSERVATIVE, creditLimit, meetsBar, type SellerPolicy, type Stats } from "../agents/src/policy.js";
import { STATE_FILE, loadWallets, publishedAddresses, type RoleAddresses } from "../agents/src/wallets.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.WEB_PORT ?? 4300);
const EXPLORERS: Record<number, string> = { 133: "https://testnet-explorer.hskchain.net", 177: "https://hsk.blockscout.com" };

let cached: { key: string; ledger: Ledger } | undefined;

/** Finds where the ledger is from .env or from the state file the demo left behind */
async function resolveLedger(): Promise<Ledger> {
  let rpcUrl = process.env.LEDGER_RPC_URL?.trim() ?? "";
  let address = process.env.LEDGER_ADDRESS?.trim() ?? "";
  if (!address && existsSync(STATE_FILE)) {
    const st = JSON.parse(readFileSync(STATE_FILE, "utf8"));
    if (!rpcUrl || rpcUrl === st.rpcUrl) {
      rpcUrl = st.rpcUrl;
      address = st.address;
    }
  }
  if (!rpcUrl || !address) {
    throw new Error("Ledger not found. Put LEDGER_RPC_URL and LEDGER_ADDRESS in .env, or run the demo against an external anvil first.");
  }
  const key = `${rpcUrl}|${address}`;
  if (cached?.key !== key) cached = { key, ledger: await Ledger.connect(rpcUrl, address as Address) };
  return cached.ledger;
}

type HspTag = "live" | "mock" | "none" | "unknown";

/** Per-file cache of the payment references found in a run log, keyed by file name and invalidated by size. */
const refCache = new Map<string, { size: number; refs: Array<[string, string]> }>();

/** Collects paymentRef hash -> raw text from runs/*.jsonl */
function paymentRefs(): Map<string, string> {
  const map = new Map<string, string>();
  // The receipts of the published live runs are tracked in the repository; everything else comes from the local run logs
  for (const raw of publishedRefSources()) map.set(keccak256(toHex(raw)).toLowerCase(), raw);
  if (!existsSync("runs")) return map;
  // Every run log is read, not only the newest ones: an older live run must not lose its tags
  // just because later runs (tests included) wrote more log files.
  for (const f of readdirSync("runs").filter((x) => x.endsWith(".jsonl"))) {
    const file = path.join("runs", f);
    const size = statSync(file).size;
    let hit = refCache.get(f);
    if (!hit || hit.size !== size) {
      const refs: Array<[string, string]> = [];
      for (const line of readFileSync(file, "utf8").split("\n")) {
        if (!line.includes("payment_ref_raw")) continue;
        try {
          const raw = JSON.parse(line).payment_ref_raw;
          if (typeof raw === "string") refs.push([keccak256(toHex(raw)).toLowerCase(), raw]);
        } catch {
          /* skip broken lines */
        }
      }
      hit = { size, refs };
      refCache.set(f, hit);
    }
    for (const [hash, raw] of hit.refs) map.set(hash, raw);
  }
  return map;
}

function tagOf(raw: string | undefined): HspTag {
  if (!raw) return "unknown";
  if (raw.startsWith("hsp:live:")) return "live";
  if (raw.startsWith("hsp:mock:")) return "mock";
  if (raw.startsWith("fake:")) return "none";
  return "unknown";
}

function eligibility(policy: SellerPolicy, stats: Stats, score: number) {
  if (stats.defaults > 0) return { seller: policy.name, ok: false, text: "Prepaid only (default on record)" };
  if (!meetsBar(policy, stats, score)) {
    const why = score < policy.minScore ? `score ${score} < ${policy.minScore}` : "late repayment on record";
    return { seller: policy.name, ok: false, text: `No credit (${why}). Prepay or bring a guarantor` };
  }
  const limit = creditLimit(policy, stats);
  const available = limit - stats.outstanding;
  return {
    seller: policy.name,
    ok: true,
    text: `Credit available`,
    limit,
    available: available > 0n ? available : 0n,
    termDays: policy.termDays,
  };
}

/**
 * Reads the events a little at a time from the deploy block on and keeps them.
 * Public RPCs drop results when asked for a wide range at once, so the range is read 2000 blocks at a time.
 */
const CHUNK = 2000n;
const MAX_CHUNKS_PER_POLL = 25n;
let scan: { key: string; next: bigint; logs: any[] } | undefined;
/** Block timestamps never change, so they are kept for good */
const blockTs = new Map<string, bigint>();

function deployBlock(ledger: Ledger): bigint | undefined {
  return deployBlockOf(ledger.chainId, ledger.address);
}

async function scanEvents(ledger: Ledger): Promise<any[]> {
  const latest = await ledger.pub.getBlockNumber();
  const key = `${ledger.chainId}|${ledger.address}`;
  if (scan?.key !== key) {
    const fallback = ledger.isAnvil ? 0n : latest > 9000n ? latest - 9000n : 0n;
    scan = { key, next: deployBlock(ledger) ?? fallback, logs: [] };
  }
  for (let i = 0n; i < MAX_CHUNKS_PER_POLL && scan.next <= latest; i++) {
    const to = scan.next + CHUNK - 1n < latest ? scan.next + CHUNK - 1n : latest;
    const part = await ledger.pub.getContractEvents({ address: ledger.address, abi: ledgerAbi, fromBlock: scan.next, toBlock: to });
    scan.logs.push(...part);
    scan.next = to + 1n;
  }
  if (scan.logs.length > 500) scan.logs = scan.logs.slice(-500);
  return scan.logs;
}

/** Who is who. From the keys in .env; without them, the public addresses of a chain with published ledgers. The view only reads. */
function roleAddresses(ledger: Ledger): RoleAddresses {
  try {
    return loadWallets(ledger.isAnvil, ["DEPLOYER_KEY", "FAKE_SELLER_KEY"]);
  } catch (e) {
    const known = publishedAddresses(ledger.chainId);
    if (!known) throw e;
    return known;
  }
}

async function buildState() {
  const ledger = await resolveLedger();
  const w = roleAddresses(ledger);
  const trusted = [w.conservative.address, w.aggressive.address];
  const names: Array<[string, string]> = [
    [w.A.address, "A"],
    [w.B.address, "B"],
    [w.conservative.address, "Conservative seller"],
    [w.aggressive.address, "Aggressive seller"],
    [w.fake.address, "Fake seller"],
  ];
  const nameOf = (a: string) => names.find(([x]) => sameAddr(x, a))?.[1] ?? `${a.slice(0, 6)}…${a.slice(-4)}`;

  const [now, dayLength, ious] = await Promise.all([ledger.now(), ledger.dayLength(), ledger.allIOUs()]);

  const agents = await Promise.all(
    [w.A, w.B].map(async (acct, i) => {
      const [stats, scoreSeller, scoreAll] = await Promise.all([
        ledger.statsOf(acct.address, trusted),
        ledger.scoreOf(acct.address, trusted),
        ledger.scoreAll(acct.address),
      ]);
      return {
        name: i === 0 ? "A" : "B",
        address: acct.address,
        scoreSeller,
        scoreAll,
        stats,
        eligibility: [CONSERVATIVE, AGGRESSIVE].map((p) => eligibility(p, stats, scoreSeller)),
      };
    }),
  );

  // events
  const refs = paymentRefs();
  let events: unknown[] = [];
  let eventsNote = "";
  try {
    const logs = await scanEvents(ledger);
    const recent = logs.slice(-40).reverse();
    const missing = [...new Set(recent.map((l) => l.blockNumber as bigint))].filter((b) => !blockTs.has(`${ledger.chainId}:${b}`));
    await Promise.all(
      missing.map(async (b) => blockTs.set(`${ledger.chainId}:${b}`, (await ledger.pub.getBlock({ blockNumber: b })).timestamp)),
    );
    events = recent.map((l) => {
      const a = l.args as Record<string, any>;
      const refRaw = a.paymentRef ? refs.get(String(a.paymentRef).toLowerCase()) : undefined;
      const usdc = (v: bigint) => `${Number(v) / 1e6} USDC`;
      let text = "";
      let kind = "info";
      switch (l.eventName) {
        case "PrepaidRecorded":
          text = `${nameOf(a.creditor)} recorded a prepayment of ${usdc(a.amount)} by ${nameOf(a.buyer)}`;
          kind = "pay";
          break;
        case "IOUOpened":
          text =
            `IOU #${a.iouId} opened: ${nameOf(a.buyer)} → ${nameOf(a.creditor)} ${usdc(a.amount)}` +
            (sameAddr(a.guarantor, ZERO_ADDRESS) ? "" : `, guarantor ${nameOf(a.guarantor)}`);
          kind = "credit";
          break;
        case "Repaid":
          text = `IOU #${a.iouId} repaid: ${nameOf(a.buyer)} → ${nameOf(a.creditor)} ${usdc(a.amount)} (${a.onTime ? "on time" : "late"})`;
          kind = a.onTime ? "pay" : "warn";
          break;
        case "Defaulted":
          text =
            `IOU #${a.iouId} defaulted: ${nameOf(a.buyer)}` +
            (sameAddr(a.guarantor, ZERO_ADDRESS) ? "" : `. The debt passes to guarantor ${nameOf(a.guarantor)}`);
          kind = "bad";
          break;
        case "GuarantorPaid":
          text = `IOU #${a.iouId} guarantor payment: ${nameOf(a.guarantor)} → ${nameOf(a.creditor)} ${usdc(a.amount)}`;
          kind = "warn";
          break;
        case "GuarantorDefaulted":
          text = `IOU #${a.iouId} guarantor defaulted: ${nameOf(a.guarantor)}`;
          kind = "bad";
          break;
      }
      return {
        name: l.eventName,
        kind,
        text,
        tx: l.transactionHash,
        ts: blockTs.get(`${ledger.chainId}:${l.blockNumber}`),
        hasPayment: a.paymentRef !== undefined,
        hsp: a.paymentRef !== undefined ? tagOf(refRaw) : null,
        refRaw: refRaw ?? null,
      };
    });
  } catch (e) {
    eventsNote = `Could not read the events: ${(e as Error).message.split("\n")[0]}`;
  }

  return {
    chain: { id: ledger.chainId, name: ledger.chain.name, explorer: EXPLORERS[ledger.chainId] ?? null },
    ledger: ledger.address,
    dayLength,
    now,
    hspMode: (process.env.HSP_MODE ?? "mock") === "live" ? "live" : "mock",
    agents,
    ious: ious
      .map((i) => ({
        id: i.id,
        buyer: nameOf(i.buyer),
        creditor: nameOf(i.creditor),
        guarantor: sameAddr(i.guarantor, ZERO_ADDRESS) ? null : nameOf(i.guarantor),
        amount: i.amount,
        status: i.status,
        statusLabel: IOU_STATUS_LABEL[i.status],
        dueAt: i.dueAt,
        guarantorDueAt: i.guarantorDueAt,
      }))
      .reverse(),
    events,
    eventsNote,
  };
}

/** The page asks every 2 seconds. So that requests do not pile up on a slow RPC, only one state is built at a time and it is reused for a moment */
let building: Promise<string> | undefined;
let lastState: { at: number; body: string } | undefined;
function stateJson(): Promise<string> {
  if (lastState && Date.now() - lastState.at < 1500) return Promise.resolve(lastState.body);
  building ??= buildState()
    .then((st) => {
      const body = JSON.stringify(st, jsonSafe);
      lastState = { at: Date.now(), body };
      return body;
    })
    .finally(() => {
      building = undefined;
    });
  return building;
}

const server = createServer(async (req, res) => {
  const url = (req.url ?? "/").split("?")[0];
  try {
    if (url === "/api/state") {
      const body = await stateJson();
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      return res.end(body);
    }
    if (url === "/" || url === "/index.html") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      return res.end(readFileSync(path.join(here, "index.html")));
    }
    res.writeHead(404).end("not found");
  } catch (e) {
    res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: (e as Error).message }));
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`Ledger view: http://127.0.0.1:${PORT}  (reads the contract only)`);
});
