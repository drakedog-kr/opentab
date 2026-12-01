/**
 * 장부 화면 서버. 컨트랙트를 읽기만 한다 (쓰기 없음, 키로 서명하지 않음).
 *
 *   npm run web      # http://127.0.0.1:4300
 *
 * HSP 실행이 실제인지 모의인지는 runs/*.jsonl 로그의 paymentRef 원문으로 구분한다.
 * 원문을 찾지 못한 기록은 "확인 불가"로 표시한다 (지어내지 않는다).
 */
import "dotenv/config";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { keccak256, toHex, type Address } from "viem";
import { IOU_STATUS_KO, Ledger, ZERO_ADDRESS, sameAddr } from "../agents/src/ledger.js";
import { ledgerAbi } from "../agents/src/ledgerAbi.js";
import { jsonSafe } from "../agents/src/log.js";
import { AGGRESSIVE, CONSERVATIVE, creditLimit, meetsBar, type SellerPolicy, type Stats } from "../agents/src/policy.js";
import { STATE_FILE, loadWallets } from "../agents/src/wallets.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.WEB_PORT ?? 4300);
const EXPLORERS: Record<number, string> = { 133: "https://testnet-explorer.hskchain.net", 177: "https://hsk.blockscout.com" };

let cached: { key: string; ledger: Ledger } | undefined;

/** .env 또는 데모가 남긴 상태 파일에서 장부 위치를 찾는다 */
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
    throw new Error("장부를 찾지 못했습니다. .env에 LEDGER_RPC_URL과 LEDGER_ADDRESS를 넣거나, 외부 anvil에 데모를 먼저 실행하세요.");
  }
  const key = `${rpcUrl}|${address}`;
  if (cached?.key !== key) cached = { key, ledger: await Ledger.connect(rpcUrl, address as Address) };
  return cached.ledger;
}

type HspTag = "live" | "mock" | "none" | "unknown";

/** runs/*.jsonl에서 paymentRef 해시 -> 원문을 모은다 */
function paymentRefs(): Map<string, string> {
  const map = new Map<string, string>();
  if (!existsSync("runs")) return map;
  const files = readdirSync("runs")
    .filter((f) => f.endsWith(".jsonl"))
    .sort()
    .slice(-20);
  for (const f of files) {
    for (const line of readFileSync(path.join("runs", f), "utf8").split("\n")) {
      if (!line.includes("payment_ref_raw")) continue;
      try {
        const raw = JSON.parse(line).payment_ref_raw;
        if (typeof raw === "string") map.set(keccak256(toHex(raw)).toLowerCase(), raw);
      } catch {
        /* 깨진 줄은 건너뛴다 */
      }
    }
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
  if (stats.defaults > 0) return { seller: policy.name, ok: false, text: "선불만 가능 (부도 이력)" };
  if (!meetsBar(policy, stats, score)) {
    const why = score < policy.minScore ? `점수 ${score} < ${policy.minScore}` : "연체 이력";
    return { seller: policy.name, ok: false, text: `외상 불가 (${why}). 선불 또는 보증` };
  }
  const limit = creditLimit(policy, stats);
  const available = limit - stats.outstanding;
  return {
    seller: policy.name,
    ok: true,
    text: `외상 가능`,
    limit,
    available: available > 0n ? available : 0n,
    termDays: policy.termDays,
  };
}

/**
 * 이벤트를 배포 블록부터 조금씩 읽어 쌓아 둔다.
 * 공개 RPC는 넓은 범위를 한 번에 물으면 결과를 빠뜨리므로 2000블록씩 나눠 읽는다.
 */
const CHUNK = 2000n;
const MAX_CHUNKS_PER_POLL = 25n;
let scan: { key: string; next: bigint; logs: any[] } | undefined;
/** 블록 시각은 바뀌지 않으므로 계속 들고 있는다 */
const blockTs = new Map<string, bigint>();

function deployBlock(ledger: Ledger): bigint | undefined {
  if (process.env.LEDGER_FROM_BLOCK) return BigInt(process.env.LEDGER_FROM_BLOCK);
  // forge가 남긴 배포 기록에서 이 장부의 배포 블록을 찾는다
  const file = path.join("contracts", "broadcast", "Deploy.s.sol", String(ledger.chainId), "run-latest.json");
  if (!existsSync(file)) return undefined;
  try {
    const run = JSON.parse(readFileSync(file, "utf8"));
    const r = (run.receipts ?? []).find((x: any) => x.contractAddress && sameAddr(x.contractAddress, ledger.address));
    return r ? BigInt(r.blockNumber) : undefined;
  } catch {
    return undefined;
  }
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

async function buildState() {
  const ledger = await resolveLedger();
  const w = loadWallets(ledger.isAnvil, ["DEPLOYER_KEY", "FAKE_SELLER_KEY"]);
  const trusted = [w.conservative.address, w.aggressive.address];
  const names: Array<[string, string]> = [
    [w.A.address, "A"],
    [w.B.address, "B"],
    [w.conservative.address, "보수형 판매자"],
    [w.aggressive.address, "공격형 판매자"],
    [w.fake.address, "가짜 판매자"],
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

  // 이벤트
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
          text = `${nameOf(a.creditor)}가 ${nameOf(a.buyer)}의 선불 결제 ${usdc(a.amount)}를 기록`;
          kind = "pay";
          break;
        case "IOUOpened":
          text =
            `외상 #${a.iouId} 개설: ${nameOf(a.buyer)} → ${nameOf(a.creditor)} ${usdc(a.amount)}` +
            (sameAddr(a.guarantor, ZERO_ADDRESS) ? "" : `, 보증인 ${nameOf(a.guarantor)}`);
          kind = "credit";
          break;
        case "Repaid":
          text = `외상 #${a.iouId} 상환: ${nameOf(a.buyer)} → ${nameOf(a.creditor)} ${usdc(a.amount)} (${a.onTime ? "기한 내" : "연체"})`;
          kind = a.onTime ? "pay" : "warn";
          break;
        case "Defaulted":
          text =
            `외상 #${a.iouId} 부도: ${nameOf(a.buyer)}` +
            (sameAddr(a.guarantor, ZERO_ADDRESS) ? "" : `. 채무가 보증인 ${nameOf(a.guarantor)}에게 넘어감`);
          kind = "bad";
          break;
        case "GuarantorPaid":
          text = `외상 #${a.iouId} 보증인 대납: ${nameOf(a.guarantor)} → ${nameOf(a.creditor)} ${usdc(a.amount)}`;
          kind = "warn";
          break;
        case "GuarantorDefaulted":
          text = `외상 #${a.iouId} 보증인 부도: ${nameOf(a.guarantor)}`;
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
    eventsNote = `이벤트를 읽지 못했습니다: ${(e as Error).message.split("\n")[0]}`;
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
        statusKo: IOU_STATUS_KO[i.status],
        dueAt: i.dueAt,
        guarantorDueAt: i.guarantorDueAt,
      }))
      .reverse(),
    events,
    eventsNote,
  };
}

/** 화면이 2초마다 묻는다. 느린 RPC에서 요청이 쌓이지 않게 한 번에 하나만 만들고 잠깐 재사용한다 */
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
  console.log(`장부 화면: http://127.0.0.1:${PORT}  (컨트랙트 읽기 전용)`);
});
