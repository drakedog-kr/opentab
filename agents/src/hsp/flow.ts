/**
 * HSP 결제 절차 (브리프 8절).
 *
 * 판매 측: createOrder -> (구매 측 결제) -> waitFinalized -> 장부 기록
 * 구매 측: payOrder = prepare -> [승인] -> 서명 -> finalize -> [승인] -> submit
 *
 * 인자는 buildArgs()가 조회한 스키마에 맞춰 만든다. 응답은 고치지 않고 다음 단계에 넘긴다.
 */
import { keccak256, toHex, type Hex, type LocalAccount } from "viem";
import type { ApproveFn } from "../approve.js";
import type { LogFn } from "../log.js";
import { formatUsdc } from "../policy.js";
import {
  FINAL_STATUS,
  HSP_ERR_QUOTE_EXPIRED,
  HspError,
  buildArgs,
  pick,
  type HspClient,
  type Json,
} from "./client.js";

export interface PaymentRef {
  /** 원문. mock이면 "hsp:mock:mock-flow-..." 처럼 mock임이 드러난다 */
  raw: string;
  /** 장부에 올리는 bytes32 = keccak256(원문) */
  hash: Hex;
}

export function paymentRefOf(mode: "live" | "mock", flowId: string): PaymentRef {
  const raw = `hsp:${mode}:${flowId}`;
  return { raw, hash: keccak256(toHex(raw)) };
}

export interface Order {
  flowId: string;
  paymentRequestId: string;
  amountRaw: bigint;
  payTo: string;
  merchantName: string;
  mode: "live" | "mock";
}

/** 판매 측: 네트워크와 토큰을 확인하고 주문을 만든다. */
export async function createOrder(
  hsp: HspClient,
  p: { merchantName: string; payTo: string; amountRaw: bigint; description?: string },
  log: LogFn,
  actor: string,
): Promise<Order> {
  const config = await hsp.getChainConfig(buildArgs("get_chain_config", hsp.inputSchema("get_chain_config"), {}));
  log(actor, "hsp.get_chain_config", `[HSP ${hsp.mode}] 네트워크와 토큰 확인`, { hsp: hsp.mode, config });

  const schema = hsp.inputSchema("create_order");
  const amountType = (schema.properties?.amount as { type?: string } | undefined)?.type;
  const usd = formatUsdc(p.amountRaw);
  const args = buildArgs("create_order", schema, {
    merchant_name: p.merchantName,
    pay_to: p.payTo,
    amount: amountType === "number" ? Number(usd) : usd,
    currency: "USD",
    description: p.description,
  });
  const res = await hsp.createOrder(args);
  const order: Order = {
    flowId: String(pick("create_order", res, "flow_id")),
    paymentRequestId: String(pick("create_order", res, "payment_request_id")),
    amountRaw: p.amountRaw,
    payTo: p.payTo,
    merchantName: p.merchantName,
    mode: hsp.mode,
  };
  log(actor, "hsp.create_order", `[HSP ${hsp.mode}] 주문 생성 ${usd} USD, flow_id ${order.flowId}`, {
    hsp: hsp.mode,
    flow_id: order.flowId,
    payment_request_id: order.paymentRequestId,
    args,
  });
  return order;
}

function pickProtocol(config: Json): string | undefined {
  if (process.env.HSP_PROTOCOL) return process.env.HSP_PROTOCOL;
  for (const key of ["protocols", "supported_protocols", "payment_protocols"]) {
    const v = config[key];
    if (Array.isArray(v) && typeof v[0] === "string") return v[0];
  }
  for (const key of ["protocol", "payment_protocol"]) {
    if (typeof config[key] === "string") return config[key] as string;
  }
  return undefined;
}

export interface PayParams {
  flowId: string;
  account: LocalAccount;
  /** 구매자가 알고 있는 수취 주소. prepare 응답과 다르면 중단한다 */
  expectedPayTo: string;
  /** 구매자가 동의한 금액. prepare 응답이 이보다 크면 중단한다 */
  maxAmountRaw: bigint;
  approve: ApproveFn;
  log: LogFn;
  actor: string;
}

/** 구매 측: prepare -> 승인 -> 서명 -> finalize -> 승인 -> submit. 견적 만료(30043)면 prepare부터 다시. */
export async function payOrder(hsp: HspClient, p: PayParams): Promise<{ submitted: Json | null }> {
  const { log, actor } = p;
  const tag = `[HSP ${hsp.mode}]`;
  const config = await hsp.getChainConfig(buildArgs("get_chain_config", hsp.inputSchema("get_chain_config"), {}));
  const protocol = pickProtocol(config);

  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const prep = await hsp.preparePayment(
        buildArgs("prepare_payment", hsp.inputSchema("prepare_payment"), {
          flow_id: p.flowId,
          payer: p.account.address,
          protocol,
        }),
      );
      const payTo = String(pick("prepare_payment", prep, "pay_to"));
      const totalRaw = BigInt(String(pick("prepare_payment", prep, "token_total_raw")));
      const eip712 = pick<any>("prepare_payment", prep, "eip712");
      log(actor, "hsp.prepare_payment", `${tag} 결제 준비: ${formatUsdc(totalRaw)} USDC -> ${payTo}`, {
        hsp: hsp.mode,
        flow_id: p.flowId,
        pay_to: payTo,
        token_total_raw: totalRaw,
      });

      if (payTo.toLowerCase() !== p.expectedPayTo.toLowerCase()) {
        throw new Error(`수취 주소가 다릅니다. 기대 ${p.expectedPayTo}, HSP 응답 ${payTo}. 서명하지 않습니다.`);
      }
      if (totalRaw > p.maxAmountRaw) {
        throw new Error(`금액이 동의한 한도를 넘습니다. 한도 ${p.maxAmountRaw}, HSP 응답 ${totalRaw}. 서명하지 않습니다.`);
      }

      const details = {
        "수취 주소": payTo,
        "지불 주소": p.account.address,
        token_total_raw: `${totalRaw} (${formatUsdc(totalRaw)} USDC)`,
        flow_id: p.flowId,
        "HSP 실행": hsp.mode === "live" ? "실제(live)" : "모의(mock)",
      };
      if (!(await p.approve("결제 서명", details))) throw new ApprovalDenied("서명");

      // 받은 eip712 데이터를 고치지 않고 그대로 서명한다.
      const signature = await p.account.signTypedData(eip712);
      log(actor, "hsp.sign", `${tag} EIP-712 서명 완료`, { hsp: hsp.mode, flow_id: p.flowId });

      // 서명과 prepare_payment가 준 값을 그대로 넘긴다.
      const fin = await hsp.finalizePayment(
        buildArgs("finalize_payment", hsp.inputSchema("finalize_payment"), {
          ...prep,
          flow_id: p.flowId,
          payer: p.account.address,
          protocol,
          signature,
        }),
      );
      const mandate = pick("finalize_payment", fin, "payment_mandate_json");
      log(actor, "hsp.finalize_payment", `${tag} 결제 위임장 수신`, { hsp: hsp.mode, flow_id: p.flowId });

      if (!(await p.approve("결제 제출", details))) throw new ApprovalDenied("제출");

      let submitted: Json | null = null;
      try {
        // payment_mandate_json을 고치지 않는다.
        submitted = await hsp.submitPayment(
          buildArgs("submit_payment", hsp.inputSchema("submit_payment"), {
            ...fin,
            flow_id: p.flowId,
            payment_mandate_json: mandate,
          }),
        );
      } catch (e) {
        if (e instanceof HspError) throw e;
        // 응답이 불확실하다. 새 주문을 만들지 않고 같은 flow_id를 조회하도록 넘긴다.
        log(actor, "hsp.submit_payment.uncertain", `${tag} 제출 응답 불확실: ${(e as Error).message}. 같은 flow_id를 조회합니다`, {
          hsp: hsp.mode,
          flow_id: p.flowId,
        });
        return { submitted: null };
      }
      log(actor, "hsp.submit_payment", `${tag} 결제 제출됨`, { hsp: hsp.mode, flow_id: p.flowId, response: submitted });
      return { submitted };
    } catch (e) {
      if (e instanceof HspError && e.code === HSP_ERR_QUOTE_EXPIRED && attempt < 3) {
        log(actor, "hsp.quote_expired", `${tag} 견적 만료(30043). prepare_payment부터 다시 합니다 (${attempt}/3)`, {
          hsp: hsp.mode,
          flow_id: p.flowId,
        });
        continue;
      }
      throw e;
    }
  }
  throw new Error("도달하지 않음");
}

export class ApprovalDenied extends Error {
  constructor(step: string) {
    super(`사람이 ${step}을(를) 승인하지 않았습니다. 중단합니다.`);
    this.name = "ApprovalDenied";
  }
}

export class PaymentFailed extends Error {
  constructor(
    readonly flowId: string,
    readonly status: string,
  ) {
    super(`결제 실패: flow_id ${flowId}, 상태 ${status}`);
    this.name = "PaymentFailed";
  }
}

/** 아직 확정되지 않았다. 실패가 아니다. 같은 flow_id를 다시 조회하면 된다. */
export class WaitTimeout extends Error {
  constructor(
    readonly flowId: string,
    readonly status: string,
  ) {
    super(`결제 확정 대기 시간 초과: flow_id ${flowId}, 마지막 상태 ${status}`);
    this.name = "WaitTimeout";
  }
}

export interface FinalizedPayment {
  status: string;
  response: Json;
  ref: PaymentRef;
  elapsedMs: number;
}

/**
 * query_payment를 주기적으로 조회한다 (live 15초). payment-finalized일 때만 돌아온다.
 * payment-safe는 확정이 아니다.
 */
export async function waitFinalized(
  hsp: HspClient,
  p: { flowId: string; merchantName: string; log: LogFn; actor: string; intervalMs?: number; timeoutMs?: number },
): Promise<FinalizedPayment> {
  const interval = p.intervalMs ?? (hsp.mode === "live" ? 15_000 : Number(process.env.MOCK_HSP_POLL_MS ?? 150));
  const timeout = p.timeoutMs ?? (hsp.mode === "live" ? 20 * 60_000 : 60_000);
  const start = Date.now();
  let last = "";
  for (;;) {
    const res = await hsp.queryPayment(
      buildArgs("query_payment", hsp.inputSchema("query_payment"), {
        flow_id: p.flowId,
        expected_merchant_name: p.merchantName,
      }),
    );
    const status = String(pick("query_payment", res, "status"));
    if (status !== last) {
      p.log(p.actor, "hsp.query_payment", `[HSP ${hsp.mode}] 결제 상태 ${status}`, {
        hsp: hsp.mode,
        flow_id: p.flowId,
        status,
      });
      last = status;
    }
    if (status === FINAL_STATUS) {
      return { status, response: res, ref: paymentRefOf(hsp.mode, p.flowId), elapsedMs: Date.now() - start };
    }
    if (/fail|reject|cancel|expire/i.test(status)) throw new PaymentFailed(p.flowId, status);
    if (Date.now() - start > timeout) throw new WaitTimeout(p.flowId, status);
    await new Promise((r) => setTimeout(r, interval));
  }
}
