/**
 * 데모 실행 환경: 장부, HSP 클라이언트, 판매 에이전트 2, 구매 에이전트 2, 가짜 판매자 지갑.
 *
 * - LEDGER_RPC_URL이 비어 있으면 anvil을 띄우고 컨트랙트를 배포한다 (프로세스가 끝나면 사라진다).
 * - LEDGER_RPC_URL이 anvil이고 LEDGER_ADDRESS가 비어 있으면 배포하고 .opentab-state.json에 적어 둔다.
 *   장면 스크립트를 따로따로 돌릴 때 같은 장부를 이어 쓴다.
 * - 그 밖의 체인에서는 LEDGER_ADDRESS와 지갑 키가 모두 .env에 있어야 한다.
 */
import "dotenv/config";
import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Address, Hex, LocalAccount } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { makeApprover, type ApproveFn } from "../../agents/src/approve.js";
import { BuyerAgent, type SellerRef } from "../../agents/src/buyer.js";
import { createHspClient, type HspClient } from "../../agents/src/hsp/index.js";
import { IOU_STATUS_KO, Ledger, ZERO_ADDRESS, sameAddr } from "../../agents/src/ledger.js";
import { llmEnabled } from "../../agents/src/llm.js";
import { banner, log, setLogSink } from "../../agents/src/log.js";
import { AGGRESSIVE, CONSERVATIVE, USDC, formatUsdc, type Decision } from "../../agents/src/policy.js";
import { SellerAgent, short, type Product, type QuoteResponse } from "../../agents/src/seller.js";

/** anvil이 기본으로 주는 공개 테스트 키. 실제 자금에 절대 쓰지 않는다. anvil(chainId 31337)에서만 쓴다. */
const ANVIL_KEYS: Hex[] = [
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
  "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a",
  "0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba",
];
const ROLES = ["DEPLOYER_KEY", "SELLER_CONSERVATIVE_KEY", "SELLER_AGGRESSIVE_KEY", "BUYER_A_KEY", "BUYER_B_KEY", "FAKE_SELLER_KEY"] as const;
type Role = (typeof ROLES)[number];

export const BASIC = 2n * USDC;
export const PREMIUM = 5n * USDC;
export const PRODUCTS: Product[] = [
  { id: "basic", title: "기본 리포트", priceRaw: BASIC },
  { id: "premium", title: "심화 리포트", priceRaw: PREMIUM },
];

const STATE_FILE = ".opentab-state.json";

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
  /** n일(+여유 초)이 지나게 한다. anvil은 시간을 돌리고, 그 밖의 체인은 실제로 기다린다 */
  passDays(days: number, extraSeconds?: number): Promise<void>;
  expectScore(agent: BuyerAgent, expected: { seller?: number; all?: number; outstanding?: bigint }): Promise<void>;
  expectDecision(quote: QuoteResponse, expected: Partial<Record<string, unknown>> & { kind: Decision["kind"] }): void;
  summary(title: string): Promise<void>;
  close(): Promise<void>;
}

export async function createWorld(opts: { name?: string; fresh?: boolean } = {}): Promise<World> {
  // ------------------------------------------------------------ 체인
  let rpcUrl = process.env.LEDGER_RPC_URL?.trim() ?? "";
  let anvilProc: ChildProcess | undefined;
  const ephemeral = !rpcUrl;
  if (ephemeral) {
    const started = await startAnvil();
    rpcUrl = started.rpcUrl;
    anvilProc = started.proc;
  }

  const hsp = await createHspClient();
  const hspLabel = hsp.mode === "live" ? "실제(live)" : "모의(mock)";

  // ------------------------------------------------------------ 로그 파일
  mkdirSync("runs", { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const logFile = path.join("runs", `${stamp}-${opts.name ?? "run"}-${hsp.mode}.jsonl`);
  setLogSink((line) => appendFileSync(logFile, line + "\n"));

  // ------------------------------------------------------------ 지갑
  const probe = await probeChain(rpcUrl);
  const isAnvil = probe === 31337;
  const acct = (role: Role, i: number): LocalAccount => {
    const key = process.env[role]?.trim();
    if (key) return privateKeyToAccount((key.startsWith("0x") ? key : `0x${key}`) as Hex);
    if (isAnvil) return privateKeyToAccount(ANVIL_KEYS[i]!);
    throw new Error(`${role}가 .env에 없습니다. anvil이 아닌 체인에서는 테스트 전용 지갑 키가 필요합니다.`);
  };
  const [deployer, consAcct, aggrAcct, aAcct, bAcct, fake] = ROLES.map((r, i) => acct(r, i)) as [
    LocalAccount,
    LocalAccount,
    LocalAccount,
    LocalAccount,
    LocalAccount,
    LocalAccount,
  ];

  // ------------------------------------------------------------ 장부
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
      throw new Error("LEDGER_ADDRESS가 .env에 없습니다. contracts/script/Deploy.s.sol로 먼저 배포하세요 (README 참고).");
    }
    ledger = await Ledger.deploy(rpcUrl, deployer, dayLengthEnv);
    if (!ephemeral) writeFileSync(STATE_FILE, JSON.stringify({ rpcUrl, chainId: probe, address: ledger.address }, null, 2));
    log("환경", "ledger.deploy", `CreditLedger 배포: ${ledger.address} (${ledger.chain.name}, 하루 = ${dayLengthEnv}초)`, {
      address: ledger.address,
      chain_id: ledger.chainId,
      day_length: dayLengthEnv,
    });
  }
  const dayLength = Number(await ledger.dayLength());

  // ------------------------------------------------------------ 에이전트
  const merchantName = process.env.TEAM_NAME?.trim() || (hsp.mode === "mock" ? "opentab-mock" : "");
  if (!merchantName) throw new Error("TEAM_NAME이 .env에 없습니다. live HSP에서는 팀 이름이 필요합니다.");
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
  await A.listen();
  await B.listen();
  const directory = { [aAcct.address.toLowerCase()]: A.url, [bAcct.address.toLowerCase()]: B.url };

  const conservative = new SellerAgent({ policy: CONSERVATIVE, account: consAcct, trusted, products: PRODUCTS, merchantName, directory }, ledger, hsp, log);
  const aggressive = new SellerAgent({ policy: AGGRESSIVE, account: aggrAcct, trusted, products: PRODUCTS, merchantName, directory }, ledger, hsp, log);

  banner(
    `외상 장부 데모 | HSP 실행: ${hspLabel} | 장부: ${ledger.chain.name} ${ledger.address}\n` +
      `하루 = ${dayLength}초 | 문장 생성: ${llmEnabled() ? "LLM (판정은 코드)" : "고정 템플릿"} | 로그: ${logFile}`,
  );
  if (hsp.mode === "mock") {
    console.log("  ※ HSP는 모의 실행입니다. 실제 결제는 일어나지 않습니다. 장부 기록은 위 체인에 실제로 올라갑니다.");
  }
  log("환경", "wallets", `보수형 ${short(consAcct.address)}, 공격형 ${short(aggrAcct.address)}, A ${short(aAcct.address)}, B ${short(bAcct.address)}, 가짜 판매자 ${short(fake.address)}`, {
    conservative: consAcct.address,
    aggressive: aggrAcct.address,
    A: aAcct.address,
    B: bAcct.address,
    fake: fake.address,
    hsp: hsp.mode,
  });

  await conservative.listen();
  await aggressive.listen();
  const refs = { conservative: await A.discover(conservative.url), aggressive: await A.discover(aggressive.url) };

  const led = ledger;
  const nameOf = (addr: string) =>
    [
      [aAcct.address, "A"],
      [bAcct.address, "B"],
      [consAcct.address, "보수형"],
      [aggrAcct.address, "공격형"],
      [fake.address, "가짜 판매자"],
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

    async passDays(days, extraSeconds = 2) {
      const seconds = days * dayLength + extraSeconds;
      if (led.isAnvil) {
        await led.increaseTime(seconds);
        log("환경", "time.advance", `시간 경과: ${days}일 (${seconds}초, anvil 시간 이동)`, { days, seconds, simulated: true });
        return;
      }
      const target = (await led.now()) + BigInt(seconds);
      log("환경", "time.wait", `${days}일(${seconds}초)이 지나기를 실제로 기다립니다`, { days, seconds, simulated: false });
      for (;;) {
        const now = await led.now();
        if (now >= target) break;
        if (process.env.LOG_QUIET !== "1") console.log(`    ... 남은 시간 약 ${target - now}초`);
        await new Promise((r) => setTimeout(r, Math.min(15_000, Number(target - now) * 1000 + 1500)));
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
        `${agent.cfg.name}: 판매자 기준 ${seller}점` +
        (expected.seller !== undefined ? ` (기대 ${expected.seller})` : "") +
        `, 전체 기록 ${all}점` +
        (expected.all !== undefined ? ` (기대 ${expected.all})` : "") +
        `, 미결제 ${formatUsdc(outstanding)} USDC` +
        (expected.outstanding !== undefined ? ` (기대 ${formatUsdc(expected.outstanding)})` : "");
      log("확인", bad.length ? "check.fail" : "check.ok", `${bad.length ? "✘ 불일치" : "✔ 일치"} ${line}`, {
        agent: agent.cfg.name,
        score_seller_view: seller,
        score_all_records: all,
        outstanding_raw: outstanding,
        expected,
      });
      if (bad.length) throw new Error(`기대값 불일치: ${line}`);
    },

    expectDecision(quote, expected) {
      const d = quote.decision as unknown as Record<string, unknown>;
      const bad = Object.entries(expected).filter(([k, v]) => d[k] !== v);
      const fmt = (v: unknown) => (typeof v === "bigint" ? `${formatUsdc(v)} USDC` : String(v));
      const want = Object.entries(expected)
        .map(([k, v]) => `${k}=${fmt(v)}`)
        .join(", ");
      log("확인", bad.length ? "check.fail" : "check.ok", `${bad.length ? "✘ 불일치" : "✔ 일치"} ${quote.seller} 판정: ${want}`, {
        seller: quote.seller,
        decision: quote.decision,
        expected,
      });
      if (bad.length) {
        throw new Error(`판정 불일치 (${quote.seller}): 기대 ${want}, 실제 ${bad.map(([k]) => `${k}=${fmt(d[k])}`).join(", ")}`);
      }
    },

    async summary(title) {
      if (process.env.LOG_QUIET === "1") return;
      console.log(`\n--- ${title} | HSP ${hspLabel}`);
      for (const ag of [A, B]) {
        const [st, seller, all] = await Promise.all([led.statsOf(ag.address, trusted), led.scoreOf(ag.address, trusted), led.scoreAll(ag.address)]);
        console.log(
          `  ${ag.cfg.name}: 판매자 기준 ${seller}점 | 전체 기록 ${all}점 | 누적 결제 ${formatUsdc(st.paidTotal)} USDC | 미결제 ${formatUsdc(st.outstanding)} USDC` +
            ` | 연체 ${st.late} 대납 ${st.guarantorPaid} 부도 ${st.defaults}`,
        );
      }
      const ious = await led.allIOUs();
      for (const i of ious) {
        console.log(
          `  외상 #${i.id}: ${nameOf(i.buyer)} → ${nameOf(i.creditor)} ${formatUsdc(i.amount)} USDC, ${IOU_STATUS_KO[i.status]}` +
            (sameAddr(i.guarantor, ZERO_ADDRESS) ? "" : `, 보증인 ${nameOf(i.guarantor)}`),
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

async function probeChain(rpcUrl: string): Promise<number> {
  const res = await fetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
  });
  return Number(((await res.json()) as { result: string }).result);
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
    console.error(`anvil을 실행하지 못했습니다 (${e.message}). Foundry를 설치했는지 확인하세요.`);
  });
  process.once("exit", () => proc.kill());
  const rpcUrl = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try {
      if ((await probeChain(rpcUrl)) === 31337) return { rpcUrl, proc };
    } catch {
      /* 아직 안 떴다 */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  proc.kill();
  throw new Error("anvil이 뜨지 않았습니다.");
}

export const isMain = (metaUrl: string) => Boolean(process.argv[1]) && fileURLToPath(metaUrl) === path.resolve(process.argv[1]!);

/** 장면 하나를 단독으로 실행한다 */
export async function runStandalone(name: string, fn: (w: World) => Promise<void>) {
  const w = await createWorld({ name });
  try {
    await fn(w);
    await w.summary(`${name} 종료`);
  } catch (e) {
    console.error(`\n실패: ${(e as Error).message}`);
    process.exitCode = 1;
  } finally {
    await w.close();
  }
}
