/**
 * 실제 HSP로 결제 한 건을 따라가 보며 응답 모양과 확정까지 걸리는 시간을 잰다.
 * 장부에는 아무것도 기록하지 않는다.
 *
 *   npm run hsp:probe            # 주문 생성과 결제 준비까지. 서명과 제출은 하지 않는다 (돈이 움직이지 않는다)
 *   npm run hsp:probe -- --pay   # 실제로 결제한다. 서명 전과 제출 전에 터미널에서 승인을 묻는다
 *
 * 결제 금액은 PROBE_USDC (기본 1). 구매자 A가 보수형 판매자에게 낸다.
 * 하루의 길이(DAY_LENGTH_SECONDS)는 여기서 잰 확정 시간을 보고 정한다.
 */
import "dotenv/config";
import { mkdirSync, writeFileSync } from "node:fs";
import { makeApprover } from "../agents/src/approve.js";
import {
  DEFAULT_HSP_URL,
  DEFAULT_MAX_FEE_RAW,
  HspBlockedError,
  LiveHspClient,
  buildArgs,
  checkTypedData,
  createOrder,
  payOrder,
  selectPayToken,
  waitFinalized,
} from "../agents/src/hsp/index.js";
import { jsonSafe, log } from "../agents/src/log.js";
import { formatUsdc } from "../agents/src/policy.js";
import { loadWallets } from "../agents/src/wallets.js";

const pay = process.argv.includes("--pay");
const merchantName = process.env.TEAM_NAME?.trim();
if (!merchantName) {
  console.error("TEAM_NAME이 .env에 없습니다. HSP에 등록한 팀 이름을 넣어 주세요 (대신 지어내지 않습니다).");
  process.exit(1);
}
const amountRaw = BigInt(Math.round(Number(process.env.PROBE_USDC ?? "1") * 1_000_000));
const w = loadWallets(false, ["DEPLOYER_KEY", "FAKE_SELLER_KEY", "SELLER_AGGRESSIVE_KEY", "BUYER_B_KEY"]);
const seller = w.conservative;
const buyer = w.A;
const record: Record<string, unknown> = { started_at: new Date().toISOString(), mode: "live", pay, merchant_name: merchantName };

let hsp: LiveHspClient;
try {
  hsp = await LiveHspClient.connect(process.env.HSP_MCP_URL || DEFAULT_HSP_URL);
} catch (e) {
  if (e instanceof HspBlockedError) {
    console.error(e.message);
    process.exit(2);
  }
  throw e;
}

try {
  const approve = makeApprover("live");
  const values = {
    "상점 이름(merchant_name)": merchantName,
    "수취 주소(보수형 판매자)": seller.address,
    "지불 주소(구매자 A)": buyer.address,
    금액: `${formatUsdc(amountRaw)} USD`,
    동작: pay ? "실제 결제까지 진행" : "주문 생성과 결제 준비까지 (서명·제출 없음)",
  };
  if (pay) {
    // 돈이 움직이는 실행은 사람이 터미널에서 확인한다
    if (!(await approve("HSP 상점 이름과 주소 확인", values))) throw new Error("사람이 확인하지 않았습니다. 중단합니다.");
  } else {
    // 서명과 제출이 없는 실행은 쓰는 값만 보여 준다. 상점 이름은 .env의 TEAM_NAME이다.
    console.log("\n서명 없는 확인 (돈이 움직이지 않음):");
    for (const [k, v] of Object.entries(values)) console.log(`    ${k}: ${v}`);
  }

  const order = await createOrder(hsp, { merchantName, payTo: seller.address, amountRaw, description: "probe" }, log, "probe");
  record.order = order;

  const got = await hsp.getOrder(buildArgs("get_order", hsp.inputSchema("get_order"), { flow_id: order.flowId }));
  record.get_order = got;
  console.log(`\n--- get_order 응답\n${JSON.stringify(got, null, 2)}`);

  const { token } = selectPayToken(await hsp.getChainConfig({}));
  const prep = await hsp.preparePayment(
    buildArgs("prepare_payment", hsp.inputSchema("prepare_payment"), {
      flow_id: order.flowId,
      payer: buyer.address,
      protocol: token.payment_protocol,
    }),
  );
  record.prepare_payment = prep;
  console.log(`\n--- prepare_payment 응답\n${JSON.stringify(prep, null, 2)}`);

  const totalRaw = BigInt(String(prep.token_total_raw ?? -1));
  if (totalRaw < 0n) {
    console.log("\n주의: 응답에 token_total_raw가 없습니다. flow.ts를 실제 응답에 맞춰 고쳐야 합니다.");
  } else {
    console.log(`\n총 서명 금액 ${formatUsdc(totalRaw)} ${token.symbol} (주문 ${formatUsdc(amountRaw)}, 수수료 ${formatUsdc(totalRaw - amountRaw)})`);
    try {
      checkTypedData(prep.eip712, { protocol: token.payment_protocol, payer: buyer.address, payTo: seller.address, token, totalRaw });
      console.log("서명할 데이터 검증 통과: 수취 주소, 지불 주소, 금액, 토큰, 체인이 일치합니다.");
    } catch (e) {
      console.log(`서명할 데이터 검증 실패: ${(e as Error).message}`);
    }
  }

  if (!pay) {
    console.log("\n여기까지가 서명 없는 확인입니다. 실제 결제는 `npm run hsp:probe -- --pay`로 직접 실행해 승인하세요.");
  } else {
    const t0 = Date.now();
    const paid = await payOrder(hsp, {
      flowId: order.flowId,
      account: buyer,
      expectedPayTo: seller.address,
      amountRaw,
      maxFeeRaw: DEFAULT_MAX_FEE_RAW,
      approve,
      log,
      actor: "probe",
    });
    record.submit_payment = paid.submitted;
    const submittedAt = Date.now();
    const timeline: Array<{ status: string; seconds: number }> = [];
    const fin = await waitFinalized(hsp, {
      flowId: order.flowId,
      merchantName,
      actor: "probe",
      timeoutMs: 60 * 60_000,
      log: (actor, event, human, data) => {
        const seconds = Math.round((Date.now() - submittedAt) / 1000);
        timeline.push({ status: String(data?.status), seconds });
        log(actor, event, `${human} (제출 후 ${seconds}초)`, data);
      },
    });
    record.query_payment_final = fin.response;
    record.timeline = timeline;
    record.seconds_submit_to_finalized = Math.round((Date.now() - submittedAt) / 1000);
    record.seconds_total = Math.round((Date.now() - t0) / 1000);
    console.log(`\n--- 확정까지 걸린 시간`);
    for (const t of timeline) console.log(`  ${t.status.padEnd(20)} 제출 후 ${t.seconds}초`);
    console.log(`\n제출부터 payment-finalized까지 ${record.seconds_submit_to_finalized}초. 이 값으로 DAY_LENGTH_SECONDS를 정합니다.`);
  }
} catch (e) {
  record.error = (e as Error).message;
  console.error(`\n실패: ${(e as Error).message}`);
  process.exitCode = 1;
} finally {
  mkdirSync("runs", { recursive: true });
  const file = `runs/hsp-probe-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
  writeFileSync(file, JSON.stringify(record, jsonSafe, 2));
  console.log(`기록: ${file}`);
  await hsp.close();
}
