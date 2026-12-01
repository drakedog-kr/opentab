/**
 * 테스트넷 실행 전 점검. 읽기만 한다 (트랜잭션을 보내지 않는다).
 *
 *   npm run preflight
 *
 * - 장부 체인(HSK): 장부에 기록을 올리는 지갑(배포, 판매자 둘, 가짜 판매자)의 가스 잔액
 * - 결제 체인(Ethereum Sepolia): 구매자 A, B의 테스트 USDC와 ETH
 * - .env 필수 값, 장부 주소, HSP 서버 상태
 */
import "dotenv/config";
import { createPublicClient, erc20Abi, formatEther, http, type Address } from "viem";
import { DEFAULT_HSP_URL, HspBlockedError, LiveHspClient, checkHealth, selectPayToken } from "../agents/src/hsp/index.js";
import { formatUsdc, USDC } from "../agents/src/policy.js";
import { loadWallets } from "../agents/src/wallets.js";

const HSK_TESTNET_RPC = "https://testnet.hsk.xyz";
const ledgerRpc = process.env.LEDGER_RPC_URL?.trim() || HSK_TESTNET_RPC;
const paymentRpc = process.env.PAYMENT_RPC_URL?.trim() || "https://ethereum-sepolia-rpc.publicnode.com";
/** 주최 측 안내의 결제용 테스트 토큰 (Ethereum Sepolia의 Circle 테스트 USDC). 실제 값은 HSP get_chain_config가 정한다. */
const paymentToken = (process.env.PAYMENT_TOKEN?.trim() || "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238") as Address;

// 한 번의 전체 실행(배포 + 사전 준비 + 장면 1~5)에 필요한 가스. forge 가스 리포트의 최댓값 기준, 가스 가격 2 gwei 가정.
const GAS_NEED: Record<string, { gas: bigint; why: string }> = {
  deployer: { gas: 2_700_000n, why: "배포 1회" },
  conservative: { gas: 1_300_000n, why: "선불 3, 외상 2, 상환 1, 부도 1, 대납 1" },
  aggressive: { gas: 150_000n, why: "선불 1" },
  fake: { gas: 700_000n, why: "가짜 기록 5" },
};
const USDC_NEED = { A: 10n * USDC, B: 2n * USDC };

let problems = 0;
const ok = (b: boolean) => {
  if (!b) problems++;
  return b ? "✔" : "✘";
};
const row = (mark: string, what: string, detail: string) => console.log(`  ${mark} ${what.padEnd(16)} ${detail}`);

const w = loadWallets(false);

// ---------------------------------------------------------------- .env
console.log("\n[.env]");
const hspMode = process.env.HSP_MODE ?? "mock";
row("·", "HSP_MODE", hspMode);
row(ok(Boolean(process.env.TEAM_NAME?.trim())), "TEAM_NAME", process.env.TEAM_NAME?.trim() || "비어 있음. live HSP에 필요");
row(process.env.LEDGER_RPC_URL?.trim() ? "✔" : "·", "LEDGER_RPC_URL", process.env.LEDGER_RPC_URL?.trim() || `비어 있음 (점검은 ${HSK_TESTNET_RPC}로 진행)`);

// ---------------------------------------------------------------- 장부 체인
const ledgerClient = createPublicClient({ transport: http(ledgerRpc) });
const chainId = await ledgerClient.getChainId();
const gasPrice = await ledgerClient.getGasPrice();
const assumed = gasPrice * 2n; // 여유를 두고 현재 가격의 2배로 계산
console.log(`\n[장부 체인] chainId ${chainId}, 가스 가격 ${Number(gasPrice) / 1e9} gwei`);
for (const [role, need] of Object.entries(GAS_NEED)) {
  const addr = w[role as keyof typeof w].address;
  const bal = await ledgerClient.getBalance({ address: addr });
  const required = need.gas * assumed;
  const runs = required > 0n ? bal / required : 0n;
  row(
    ok(bal >= required),
    role,
    `${addr}  잔액 ${formatEther(bal)} HSK, 1회 실행에 약 ${formatEther(required)} HSK 필요 (${need.why})` + (bal >= required ? `, 약 ${runs}회분` : ""),
  );
}

const ledgerAddr = process.env.LEDGER_ADDRESS?.trim();
if (ledgerAddr) {
  const code = await ledgerClient.getCode({ address: ledgerAddr as Address });
  row(ok(Boolean(code && code !== "0x")), "LEDGER_ADDRESS", `${ledgerAddr} ${code && code !== "0x" ? "컨트랙트 확인" : "이 주소에 컨트랙트가 없음"}`);
} else {
  row(ok(false), "LEDGER_ADDRESS", "비어 있음. 배포 후 주소를 넣어야 함");
}

// ---------------------------------------------------------------- 결제 체인
const pay = createPublicClient({ transport: http(paymentRpc) });
try {
  const payChain = await pay.getChainId();
  const [symbol, decimals] = await Promise.all([
    pay.readContract({ address: paymentToken, abi: erc20Abi, functionName: "symbol" }),
    pay.readContract({ address: paymentToken, abi: erc20Abi, functionName: "decimals" }),
  ]);
  console.log(`\n[결제 체인] chainId ${payChain}, 토큰 ${symbol} ${paymentToken} (소수 ${decimals}자리, 주최 측 안내 기준)`);
  for (const name of ["A", "B"] as const) {
    const addr = w[name].address;
    const [bal, eth] = await Promise.all([
      pay.readContract({ address: paymentToken, abi: erc20Abi, functionName: "balanceOf", args: [addr] }),
      pay.getBalance({ address: addr }),
    ]);
    row(ok(bal >= USDC_NEED[name]), `구매자 ${name}`, `${addr}  ${formatUsdc(bal)} USDC (1회 실행에 ${formatUsdc(USDC_NEED[name])} 필요), ETH ${formatEther(eth)}`);
  }
} catch (e) {
  problems++;
  console.log(`\n[결제 체인] 조회 실패: ${(e as Error).message.split("\n")[0]}`);
}

// ---------------------------------------------------------------- HSP
console.log("\n[HSP]");
const hspUrl = process.env.HSP_MCP_URL || DEFAULT_HSP_URL;
try {
  const h = await checkHealth(hspUrl);
  row("✔", "health", `${hspUrl} 응답 ${h.status}`);
  // 결제 방식은 실제 get_chain_config 응답에서 읽는다
  const live = await LiveHspClient.connect(hspUrl);
  try {
    const { token, network } = selectPayToken(await live.getChainConfig({}));
    const needsApproval = token.payment_protocol !== "eip3009";
    row(
      "✔",
      "결제 토큰",
      `${network.display_name ?? network.name}의 ${token.symbol} ${token.address}, 방식 ${token.payment_protocol}` +
        (needsApproval ? ` → 구매자가 ${token.permit2_spender}에 토큰 승인을 해 둬야 함` : " → 구매자의 토큰 승인과 가스가 필요 없음"),
    );
  } finally {
    await live.close();
  }
} catch (e) {
  const blocked = e instanceof HspBlockedError;
  problems++;
  row("✘", "health", blocked ? `${hspUrl} 차단됨 (${e.status}). IP 허용 대기 중. 재시도하지 않음` : (e as Error).message);
}

console.log(problems === 0 ? "\n준비 완료." : `\n남은 항목 ${problems}개.`);
