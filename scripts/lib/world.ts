/**
 * Demo environment: the ledger, the HSP client, two seller agents, two buyer agents, and the fake seller's wallet.
 *
 * - If LEDGER_RPC_URL is empty, anvil is started and the contract is deployed (both are gone when the process exits).
 * - If LEDGER_RPC_URL points to anvil and LEDGER_ADDRESS is empty, the contract is deployed and its address is written to .opentab-state.json,
 *   so that scene scripts run one at a time keep using the same ledger.
 * - On any other chain, LEDGER_ADDRESS and all wallet keys must be in .env.
 */
import "dotenv/config";
import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Address, LocalAccount } from "viem";
import { makeApprover, type ApproveFn } from "../../agents/src/approve.js";
import { BuyerAgent, type SellerRef } from "../../agents/src/buyer.js";
import {
  DEFAULT_HSP_GATEWAY_URL,
  createHspClient,
  gatewayPaymentFetcher,
  finalityFallbackConfig,
  paymentRpcUrl,
  rpcChainVerifier,
  selectPayToken,
  MockHspClient,
  type ChainVerifier,
  type GatewayPaymentFetcher,
  type HspClient,
} from "../../agents/src/hsp/index.js";
import { IOU_STATUS_LABEL, Ledger, ZERO_ADDRESS, sameAddr } from "../../agents/src/ledger.js";
import { llmEnabled } from "../../agents/src/llm.js";
import { banner, log, setLogSink } from "../../agents/src/log.js";
import { AGGRESSIVE, CONSERVATIVE, USDC, formatUsdc, type Decision } from "../../agents/src/policy.js";
import { STATE_FILE, loadWallets } from "../../agents/src/wallets.js";
import { receiptsFromLogs } from "./receipts.js";
import { SellerAgent, short, type Product, type QuoteResponse } from "../../agents/src/seller.js";

/**
 * Price of the Basic report. BASIC_PRICE_USDC (default 2) scales the whole scenario for a run with less test USDC:
 * the Premium report is always 2.5 times the Basic one, and every expected limit is written as a multiple of BASIC.
 */
export const BASIC = basicPrice();
export const PREMIUM = (BASIC * 5n) / 2n;

function basicPrice(): bigint {
  const raw = (process.env.BASIC_PRICE_USDC ?? "").trim() || "2";
  if (!/^\d+(\.\d{1,2})?$/.test(raw)) throw new Error(`BASIC_PRICE_USDC must be an amount in USDC with at most 2 decimals: "${raw}"`);
  const [whole, frac = ""] = raw.split(".");
  const price = BigInt(whole!) * USDC + BigInt(frac.padEnd(6, "0"));
  if (price < USDC) throw new Error("BASIC_PRICE_USDC must be at least 1: the ledger counts only payments of 1 USDC or more.");
  return price;
}
export const PRODUCTS: Product[] = [
  { id: "basic", title: "Basic report", priceRaw: BASIC },
  { id: "premium", title: "Premium report", priceRaw: PREMIUM },
];

export interface World {
  ledger: Ledger;
  hsp: HspClient;
  approve: ApproveFn;
  conservative: SellerAgent;
  aggressive: SellerAgent;
  A: BuyerAgent;
  B: BuyerAgent;
  fake: LocalAccount;
  trusted: Address[];
  refs: { conservative: SellerRef; aggressive: SellerRef };
  dayLength: number;
  /** Log file of this run (JSONL) */
  logFile: string;
  /** Lets n days (plus a few spare seconds) pass. On anvil the clock is moved forward; on any other chain it really waits */
  passDays(days: number, extraSeconds?: number): Promise<void>;
  expectScore(agent: BuyerAgent, expected: { seller?: number; all?: number; outstanding?: bigint }): Promise<void>;
  expectDecision(quote: QuoteResponse, expected: Partial<Record<string, unknown>> & { kind: Decision["kind"] }): void;
  summary(title: string): Promise<void>;
  close(): Promise<void>;
}

export async function createWorld(opts: { name?: string; fresh?: boolean } = {}): Promise<World> {
  // ------------------------------------------------------------ chain
  let rpcUrl = process.env.LEDGER_RPC_URL?.trim() ?? "";
  let anvilProc: ChildProcess | undefined;
  const ephemeral = !rpcUrl;
  if (ephemeral) {
    const started = await startAnvil();
    rpcUrl = started.rpcUrl;
    anvilProc = started.proc;
  }

  // On a chain that outlives this process, the mock keeps its submitted payments in a file, as a real server would
  // still know them: a scene run on its own can then look up the payments of an earlier run (payment proofs).
  mkdirSync("runs", { recursive: true });
  const hsp =
    (process.env.HSP_MODE ?? "mock") === "mock" && !ephemeral
      ? new MockHspClient({ stateFile: path.join("runs", "mock-hsp-flows.jsonl") })
      : await createHspClient();
  const hspLabel = hsp.mode === "live" ? "live" : "mock";

  // ------------------------------------------------------------ log file
  mkdirSync("runs", { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const logFile = path.join("runs", `${stamp}-${opts.name ?? "run"}-${hsp.mode}.jsonl`);
  setLogSink((line) => appendFileSync(logFile, line + "\n"));

  // ------------------------------------------------------------ wallets
  const probe = await probeChain(rpcUrl);
  const isAnvil = probe === 31337;
  // The deployer key is not needed when an already deployed ledger is used
  const wallets = loadWallets(isAnvil, process.env.LEDGER_ADDRESS?.trim() ? ["DEPLOYER_KEY"] : []);
  const { deployer, conservative: consAcct, aggressive: aggrAcct, A: aAcct, B: bAcct, fake } = wallets;
  if (isAnvil) {
    // The wallets in .env have no balance on the local chain. Fund them with gas for ledger records (only possible on anvil).
    for (const a of Object.values(wallets)) {
      await rpc(rpcUrl, "anvil_setBalance", [a.address, "0x56bc75e2d63100000"]); // 100 ETH
    }
  }

  // ------------------------------------------------------------ ledger
  const dayLengthEnv = BigInt(process.env.DAY_LENGTH_SECONDS || "60");
  let ledger: Ledger | undefined;
  const envAddr = process.env.LEDGER_ADDRESS?.trim();
  if (envAddr) {
    ledger = await Ledger.connect(rpcUrl, envAddr as Address);
  } else if (!ephemeral && !opts.fresh && existsSync(STATE_FILE)) {
    const st = JSON.parse(readFileSync(STATE_FILE, "utf8"));
    if (st.rpcUrl === rpcUrl && st.chainId === probe) {
      ledger = await Ledger.connect(rpcUrl, st.address).catch(() => undefined);
    }
  }
  if (!ledger) {
    if (!isAnvil) {
      throw new Error("LEDGER_ADDRESS is missing from .env. Deploy first with contracts/script/Deploy.s.sol (see the README).");
    }
    ledger = await Ledger.deploy(rpcUrl, deployer, dayLengthEnv);
    if (!ephemeral) writeFileSync(STATE_FILE, JSON.stringify({ rpcUrl, chainId: probe, address: ledger.address }, null, 2));
    log("env", "ledger.deploy", `CreditLedger deployed: ${ledger.address} (${ledger.chain.name}, one day = ${dayLengthEnv} s)`, {
      address: ledger.address,
      chain_id: ledger.chainId,
      day_length: dayLengthEnv,
    });
  }
  const dayLength = Number(await ledger.dayLength());

  // ------------------------------------------------------------ agents
  const merchantName = process.env.TEAM_NAME?.trim() || (hsp.mode === "mock" ? "opentab-mock" : "");
  if (!merchantName) throw new Error("TEAM_NAME is missing from .env. Live HSP needs the team name.");
  const approve = makeApprover(hsp.mode);
  const trusted = [consAcct.address, aggrAcct.address];

  const A = new BuyerAgent(
    {
      name: "A",
      account: aAcct,
      limits: { maxPaymentRaw: PREMIUM, maxCreditRaw: PREMIUM, maxGuaranteeRaw: BASIC, guaranteeFor: [bAcct.address.toLowerCase()] },
    },
    ledger,
    hsp,
    approve,
    log,
  );
  const B = new BuyerAgent(
    { name: "B", account: bAcct, limits: { maxPaymentRaw: PREMIUM, maxCreditRaw: PREMIUM, maxGuaranteeRaw: 0n, guaranteeFor: [] } },
    ledger,
    hsp,
    approve,
    log,
  );
  // Receipts of earlier runs. An agent's memory does not outlive its process; the run logs do.
  // A chain started for this run alone has no earlier records, and a receipt of the other HSP mode never counts.
  if (!ephemeral) {
    const kept = receiptsFromLogs().filter((r) => r.startsWith(`hsp:${hsp.mode}:`));
    A.addReceipts(kept);
    B.addReceipts(kept);
  }
  await A.listen();
  await B.listen();
  const directory = { [aAcct.address.toLowerCase()]: A.url, [bAcct.address.toLowerCase()]: B.url };

  // Fallback (off by default): how finality is confirmed when HSP's query_payment returns a query error after block inclusion
  const fbCfg = finalityFallbackConfig();
  let finalityFallback: { gateway?: boolean; chainVerifier?: ChainVerifier; gatewayFetcher?: GatewayPaymentFetcher } | undefined;
  if (hsp.mode === "live" && (fbCfg.gateway || fbCfg.onchain)) {
    finalityFallback = { gateway: fbCfg.gateway };
    if (fbCfg.onchain) {
      const { token } = selectPayToken(await hsp.getChainConfig({}));
      finalityFallback.chainVerifier = rpcChainVerifier(paymentRpcUrl(Number(token.chain_id)));
    }
  }
  if (hsp instanceof MockHspClient && (process.env.MOCK_HSP_INVALID_AFTER_SAFE === "1" || process.env.MOCK_HSP_TIMEOUT_AFTER_INCLUDED === "1")) {
    // When the behaviour seen on the live server (30001 after finality, payment timeout after the order expires) is reproduced in mock: the fallback also checks against mock records
    const mock = hsp;
    finalityFallback = {
      gatewayFetcher: async (flowId) => mock.gatewayRecord(flowId),
      chainVerifier: {
        rpcUrl: "mock",
        async check({ txHash }) {
          const ok = txHash.startsWith("mock-tx-");
          return { success: ok, transferredRaw: ok ? 1_000_000_000n : 0n, blockNumber: 1n, finalizedBlock: 2n, finalized: ok };
        },
      },
    };
  }
  // Payment proofs (on by default): a record written by another trusted creditor counts only after HSP's own record
  // of that payment confirms it. PAYMENT_PROOFS=off turns the check off and uses the contract's stats as they are.
  const proofs =
    process.env.PAYMENT_PROOFS === "off"
      ? undefined
      : hsp instanceof MockHspClient
        ? { lookup: async (flowId: string) => hsp.gatewayRecord(flowId) }
        : { lookup: gatewayPaymentFetcher(process.env.HSP_GATEWAY_URL?.trim() || DEFAULT_HSP_GATEWAY_URL) };
  const sellerBase = { trusted, products: PRODUCTS, merchantName, directory, finalityFallback, proofs };
  const conservative = new SellerAgent({ ...sellerBase, policy: CONSERVATIVE, account: consAcct }, ledger, hsp, log);
  const aggressive = new SellerAgent({ ...sellerBase, policy: AGGRESSIVE, account: aggrAcct }, ledger, hsp, log);

  banner(
    `OpenTab demo | HSP mode: ${hspLabel} | Ledger: ${ledger.chain.name} ${ledger.address}\n` +
      `One day = ${dayLength} s | Wording: ${llmEnabled() ? "LLM (decisions are made by code)" : "fixed templates"} | Log: ${logFile}` +
      (hsp.mode === "live" ? `\nPayment finality check: ${
              finalityFallback
                ? `query_payment; on a query error, ${[fbCfg.gateway && "the HSP gateway's payment status", fbCfg.onchain && "a direct on-chain check"].filter(Boolean).join(" + ")} (fallback on)`
                : "only payment-finalized from query_payment is accepted"
            }` : "") +
      `\nPayment proofs: ${proofs ? "on (records by other trusted creditors count only after HSP confirms the payment)" : "off (PAYMENT_PROOFS=off)"}`,
  );
  if (hsp.mode === "mock" && process.env.LOG_QUIET !== "1") {
    console.log("  ※ HSP is running in mock mode. No real payment takes place. Ledger records are really written to the chain above.");
  }
  log("env", "wallets", `Conservative ${short(consAcct.address)}, Aggressive ${short(aggrAcct.address)}, A ${short(aAcct.address)}, B ${short(bAcct.address)}, Fake seller ${short(fake.address)}`, {
    conservative: consAcct.address,
    aggressive: aggrAcct.address,
    A: aAcct.address,
    B: bAcct.address,
    fake: fake.address,
    hsp: hsp.mode,
  });

  if (hsp.mode === "live" && process.platform === "darwin") {
    // A live run takes a long time and has due dates to meet. Keep the Mac out of idle sleep only while this process runs (no setting is changed).
    spawn("caffeinate", ["-i", "-w", String(process.pid)], { stdio: "ignore" })
      .on("error", () => undefined)
      .unref();
  }

  if (hsp.mode === "live") {
    // HSP requires the merchant name, pay-to addresses and payer addresses to be values a human has confirmed.
    // The HSP guide asks for them one item at a time, each answered before the next. Confirmed once per run.
    const items: Array<[string, Record<string, string>]> = [
      ["Confirm the HSP team name, merchant_name (applies to this whole run)", { "Merchant name (merchant_name)": merchantName }],
      [
        "Confirm the recipient addresses, pay_to (applies to this whole run)",
        { "Pay-to address: Conservative seller": consAcct.address, "Pay-to address: Aggressive seller": aggrAcct.address },
      ],
      [
        "Confirm the payer addresses (applies to this whole run)",
        { "Payer address: buyer A": aAcct.address, "Payer address: buyer B": bAcct.address },
      ],
    ];
    for (const [title, details] of items) {
      if (!(await approve(title, details))) throw new Error(`A human did not confirm (${title}). Stopping.`);
    }
  }

  await conservative.listen();
  await aggressive.listen();
  const refs = { conservative: await A.discover(conservative.url), aggressive: await A.discover(aggressive.url) };

  const led = ledger;
  const nameOf = (addr: string) =>
    [
      [aAcct.address, "A"],
      [bAcct.address, "B"],
      [consAcct.address, "Conservative"],
      [aggrAcct.address, "Aggressive"],
      [fake.address, "Fake seller"],
    ].find(([a]) => sameAddr(a!, addr))?.[1] ?? short(addr);

  const world: World = {
    ledger,
    hsp,
    approve,
    conservative,
    aggressive,
    A,
    B,
    fake,
    trusted,
    refs,
    dayLength,
    logFile,

    async passDays(days, extraSeconds = 2) {
      const seconds = days * dayLength + extraSeconds;
      if (led.isAnvil) {
        await led.increaseTime(seconds);
        log("env", "time.advance", `Time advanced: ${days} day${days === 1 ? "" : "s"} (${seconds} s, anvil clock moved forward)`, { days, seconds, simulated: true });
        return;
      }
      const target = (await led.now()) + BigInt(seconds);
      log("env", "time.wait", `Waiting in real time for ${days} day${days === 1 ? "" : "s"} (${seconds} s) to pass`, { days, seconds, simulated: false });
      for (;;) {
        const now = await led.now();
        if (now >= target) break;
        const left = Number(target - now);
        if (process.env.LOG_QUIET !== "1") console.log(`    ... about ${left >= 120 ? `${Math.round(left / 60)} min` : `${left} s`} left`);
        await new Promise((r) => setTimeout(r, Math.min(60_000, left * 1000 + 1500)));
      }
    },

    async expectScore(agent, expected) {
      const [seller, all, outstanding] = await Promise.all([
        led.scoreOf(agent.address, trusted),
        led.scoreAll(agent.address),
        led.outstandingOf(agent.address),
      ]);
      const got: Record<string, unknown> = { seller, all, outstanding };
      const bad = Object.entries(expected).filter(([k, v]) => got[k] !== v);
      const line =
        `${agent.cfg.name}: seller-view score ${seller}` +
        (expected.seller !== undefined ? ` (expected ${expected.seller})` : "") +
        `, all-records score ${all}` +
        (expected.all !== undefined ? ` (expected ${expected.all})` : "") +
        `, outstanding ${formatUsdc(outstanding)} USDC` +
        (expected.outstanding !== undefined ? ` (expected ${formatUsdc(expected.outstanding)})` : "");
      log("check", bad.length ? "check.fail" : "check.ok", `${bad.length ? "✘ mismatch" : "✔ match"} ${line}`, {
        agent: agent.cfg.name,
        score_seller_view: seller,
        score_all_records: all,
        outstanding_raw: outstanding,
        expected,
      });
      if (bad.length) throw new Error(`Expected value mismatch: ${line}`);
    },

    expectDecision(quote, expected) {
      const d = quote.decision as unknown as Record<string, unknown>;
      const bad = Object.entries(expected).filter(([k, v]) => d[k] !== v);
      const fmt = (v: unknown) => (typeof v === "bigint" ? `${formatUsdc(v)} USDC` : String(v));
      const want = Object.entries(expected)
        .map(([k, v]) => `${k}=${fmt(v)}`)
        .join(", ");
      log("check", bad.length ? "check.fail" : "check.ok", `${bad.length ? "✘ mismatch" : "✔ match"} ${quote.seller} decision: ${want}`, {
        seller: quote.seller,
        decision: quote.decision,
        expected,
      });
      if (bad.length) {
        throw new Error(`Decision mismatch (${quote.seller}): expected ${want}, got ${bad.map(([k]) => `${k}=${fmt(d[k])}`).join(", ")}`);
      }
    },

    async summary(title) {
      if (process.env.LOG_QUIET === "1") return;
      console.log(`\n--- ${title} | HSP ${hspLabel}`);
      for (const ag of [A, B]) {
        const [st, seller, all] = await Promise.all([led.statsOf(ag.address, trusted), led.scoreOf(ag.address, trusted), led.scoreAll(ag.address)]);
        console.log(
          `  ${ag.cfg.name}: seller-view score ${seller} | all-records score ${all} | total paid ${formatUsdc(st.paidTotal)} USDC | outstanding ${formatUsdc(st.outstanding)} USDC` +
            ` | late ${st.late}, guarantor payments ${st.guarantorPaid}, defaults ${st.defaults}`,
        );
      }
      const ious = await led.allIOUs();
      for (const i of ious) {
        console.log(
          `  IOU #${i.id}: ${nameOf(i.buyer)} → ${nameOf(i.creditor)} ${formatUsdc(i.amount)} USDC, ${IOU_STATUS_LABEL[i.status]}` +
            (sameAddr(i.guarantor, ZERO_ADDRESS) ? "" : `, guarantor ${nameOf(i.guarantor)}`),
        );
      }
    },

    async close() {
      await Promise.all([conservative.close(), aggressive.close(), A.close(), B.close()]);
      await hsp.close();
      setLogSink(undefined);
      anvilProc?.kill();
    },
  };
  return world;
}

async function rpc<T = unknown>(rpcUrl: string, method: string, params: unknown[] = []): Promise<T> {
  const res = await fetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const body = (await res.json()) as { result?: T; error?: { message: string } };
  if (body.error) throw new Error(`${method}: ${body.error.message}`);
  return body.result as T;
}

async function probeChain(rpcUrl: string): Promise<number> {
  return Number(await rpc<string>(rpcUrl, "eth_chainId"));
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });
}

async function startAnvil(): Promise<{ rpcUrl: string; proc: ChildProcess }> {
  const port = await freePort();
  const local = path.join(homedir(), ".foundry", "bin", "anvil");
  const bin = existsSync(local) ? local : "anvil";
  const proc = spawn(bin, ["--port", String(port), "--silent"], { stdio: "ignore" });
  proc.once("error", (e) => {
    console.error(`Could not start anvil (${e.message}). Check that Foundry is installed.`);
  });
  process.once("exit", () => proc.kill());
  const rpcUrl = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try {
      if ((await probeChain(rpcUrl)) === 31337) return { rpcUrl, proc };
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  proc.kill();
  throw new Error("anvil did not come up.");
}

export const isMain = (metaUrl: string) => Boolean(process.argv[1]) && fileURLToPath(metaUrl) === path.resolve(process.argv[1]!);

/** Runs a single scene on its own */
export async function runStandalone(name: string, fn: (w: World) => Promise<void>) {
  const w = await createWorld({ name });
  try {
    await fn(w);
    await w.summary(`${name} finished`);
  } catch (e) {
    console.error(`\nFailed: ${(e as Error).message}`);
    process.exitCode = 1;
  } finally {
    await w.close();
  }
}
