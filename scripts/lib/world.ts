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
import type { Address, LocalAccount } from "viem";
import { makeApprover, type ApproveFn } from "../../agents/src/approve.js";
import { BuyerAgent, type SellerRef } from "../../agents/src/buyer.js";
import {
  createHspClient,
  finalityFallbackConfig,
  paymentRpcUrl,
  rpcChainVerifier,
  selectPayToken,
  MockHspClient,
  type ChainVerifier,
  type GatewayPaymentFetcher,
  type HspClient,
} from "../../agents/src/hsp/index.js";
import { IOU_STATUS_KO, Ledger, ZERO_ADDRESS, sameAddr } from "../../agents/src/ledger.js";
import { llmEnabled } from "../../agents/src/llm.js";
import { banner, log, setLogSink } from "../../agents/src/log.js";
import { AGGRESSIVE, CONSERVATIVE, USDC, formatUsdc, type Decision } from "../../agents/src/policy.js";
import { STATE_FILE, loadWallets } from "../../agents/src/wallets.js";
import { SellerAgent, short, type Product, type QuoteResponse } from "../../agents/src/seller.js";

export const BASIC = 2n * USDC;
export const PREMIUM = 5n * USDC;
export const PRODUCTS: Product[] = [
  { id: "basic", title: "기본 리포트", priceRaw: BASIC },
  { id: "premium", title: "심화 리포트", priceRaw: PREMIUM },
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
  /** 이 실행의 로그 파일 (JSONL) */
  logFile: string;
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
  // 배포 키는 이미 배포된 장부를 쓸 때는 없어도 된다
  const wallets = loadWallets(isAnvil, process.env.LEDGER_ADDRESS?.trim() ? ["DEPLOYER_KEY"] : []);
  const { deployer, conservative: consAcct, aggressive: aggrAcct, A: aAcct, B: bAcct, fake } = wallets;
  if (isAnvil) {
    // .env의 지갑은 로컬 체인에 잔액이 없다. 장부 기록에 쓸 가스를 채워 둔다 (anvil에서만 되는 일).
    for (const a of Object.values(wallets)) {
      await rpc(rpcUrl, "anvil_setBalance", [a.address, "0x56bc75e2d63100000"]); // 100 ETH
    }
  }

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

  // 대체 경로 (기본 꺼짐): HSP의 query_payment가 블록 포함 뒤 조회 오류를 낼 때 확정을 확인하는 방법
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
    // 실제 서버에서 본 현상(확정 뒤 30001, 주문 만료 뒤 payment timeout)을 모의로 재현할 때: 대체 경로도 모의 기록으로 확인한다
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
  const sellerBase = { trusted, products: PRODUCTS, merchantName, directory, finalityFallback };
  const conservative = new SellerAgent({ ...sellerBase, policy: CONSERVATIVE, account: consAcct }, ledger, hsp, log);
  const aggressive = new SellerAgent({ ...sellerBase, policy: AGGRESSIVE, account: aggrAcct }, ledger, hsp, log);

  banner(
    `외상 장부 데모 | HSP 실행: ${hspLabel} | 장부: ${ledger.chain.name} ${ledger.address}\n` +
      `하루 = ${dayLength}초 | 문장 생성: ${llmEnabled() ? "LLM (판정은 코드)" : "고정 템플릿"} | 로그: ${logFile}` +
      (hsp.mode === "live" ? `\n결제 확정 확인: ${
              finalityFallback
                ? `query_payment, 조회 오류 시 ${[fbCfg.gateway && "HSP 게이트웨이의 결제 상태", fbCfg.onchain && "체인 직접 확인"].filter(Boolean).join(" + ")} (대체 경로 켜짐)`
                : "query_payment의 payment-finalized만 인정"
            }` : ""),
  );
  if (hsp.mode === "mock" && process.env.LOG_QUIET !== "1") {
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

  if (hsp.mode === "live" && process.platform === "darwin") {
    // 실제 실행은 오래 걸리고 기한이 있다. 이 프로세스가 도는 동안만 Mac이 유휴 잠자기에 들지 않게 한다 (설정은 바꾸지 않는다).
    spawn("caffeinate", ["-i", "-w", String(process.pid)], { stdio: "ignore" })
      .on("error", () => undefined)
      .unref();
  }

  if (hsp.mode === "live") {
    // HSP는 상점 이름, 수취 주소, 지불 주소를 사람이 확인한 값으로만 쓰라고 요구한다. 실행마다 한 번 확인한다.
    const confirmed = await approve("HSP 상점 이름과 주소 확인 (이 실행 전체에 적용)", {
      "상점 이름(merchant_name)": merchantName,
      "수취 주소: 보수형 판매자": consAcct.address,
      "수취 주소: 공격형 판매자": aggrAcct.address,
      "지불 주소: 구매자 A": aAcct.address,
      "지불 주소: 구매자 B": bAcct.address,
    });
    if (!confirmed) throw new Error("사람이 상점 이름과 주소를 확인하지 않았습니다. 중단합니다.");
  }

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
    logFile,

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
        const left = Number(target - now);
        if (process.env.LOG_QUIET !== "1") console.log(`    ... 남은 시간 약 ${left >= 120 ? `${Math.round(left / 60)}분` : `${left}초`}`);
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
