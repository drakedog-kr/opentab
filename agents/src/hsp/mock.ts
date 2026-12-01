/**
 * HSP 모의 구현. 실제 결제는 일어나지 않는다.
 * 모든 식별자에 "mock"이 들어가고, 모든 응답에 mock: true가 붙는다.
 *
 * 입력 스키마는 실제 HSP MCP 서버(2026-12-01 조회)와 같은 모양이다.
 * 응답의 모양은 실제 서버와 다를 수 있다 (flow.ts가 쓰는 필드만 맞춘다).
 *
 * - 상태는 제출 뒤 시간에 따라 submitted → verified → included → safe → finalized로 바뀐다.
 * - 견적은 5분 뒤 만료된다 (오류 코드 30043).
 * - failNextPayment()로 실패 상태를 흉내 낸다.
 */
import { recoverTypedDataAddress, type Hex } from "viem";
import {
  BaseHspClient,
  DEFAULT_PAY_CHAIN_ID,
  DEFAULT_PAY_TOKEN,
  HSP_ERR_QUOTE_EXPIRED,
  HspError,
  PAYMENT_STATUS_ORDER,
  type HspTool,
  type Json,
  type ToolSchema,
} from "./client.js";

const str = { type: "string" };
const obj = { type: "object", additionalProperties: true };
const SCHEMAS: Record<HspTool, ToolSchema> = {
  get_chain_config: { type: "object", additionalProperties: false },
  create_order: {
    type: "object",
    properties: { merchant_name: str, pay_to: str, cart_mandate: obj, redirect_url: str },
    required: ["merchant_name", "pay_to", "cart_mandate"],
    additionalProperties: false,
  },
  get_order: { type: "object", properties: { flow_id: str }, required: ["flow_id"], additionalProperties: false },
  estimate_fee: {
    type: "object",
    properties: { payment_request_id: str, payment_payload: str, merchant_name: str },
    required: ["payment_request_id", "payment_payload", "merchant_name"],
    additionalProperties: false,
  },
  prepare_payment: {
    type: "object",
    properties: { flow_id: str, payer: str, protocol: str },
    required: ["flow_id", "payer", "protocol"],
    additionalProperties: false,
  },
  finalize_payment: {
    type: "object",
    properties: { signature: str, payment_payload: obj, payment_mandate_contents: obj, cart_hash: str },
    required: ["signature", "payment_payload", "payment_mandate_contents", "cart_hash"],
    additionalProperties: false,
  },
  submit_payment: {
    type: "object",
    properties: { payment_mandate_json: str },
    required: ["payment_mandate_json"],
    additionalProperties: false,
  },
  query_payment: {
    type: "object",
    properties: { payment_request_id: str, flow_id: str, expected_merchant_name: str },
    required: ["expected_merchant_name"],
    additionalProperties: false,
  },
};

export const MOCK_NETWORK = "sepolia";
export const MOCK_CHAIN_ID = DEFAULT_PAY_CHAIN_ID;
/** 주최 측 안내의 테스트 USDC 주소. mock에서는 표시용일 뿐 전송은 일어나지 않는다. */
export const MOCK_TOKEN = DEFAULT_PAY_TOKEN;
const QUOTE_TTL_MS = 5 * 60 * 1000;

interface Quote {
  cartHash: string;
  payer: string;
  expiresAt: number;
  typedData: Json;
  totalRaw: bigint;
}

interface Flow {
  flowId: string;
  paymentRequestId: string;
  merchantName: string;
  payTo: string;
  amountRaw: bigint;
  createdAt: number;
  quote?: Quote;
  signature?: string;
  mandate?: string;
  submittedAt?: number;
  txHash?: string;
  fail?: boolean;
}

export interface MockHspOptions {
  /** 상태가 한 단계 넘어가는 데 걸리는 시간 (ms) */
  stepMs?: number;
  /** 주문 금액 위에 붙이는 수수료 (6자리 정수). 기본 0 */
  feeRaw?: bigint;
  /** 확정될 시점부터 조회에 "gateway code 30001: payment invalid" 오류를 낸다 (실제 서버에서 본 현상) */
  invalidAfterSafe?: boolean;
  /** payment-safe부터 조회에 "gateway code 10003: payment timeout" 오류를 낸다 (주문 유효 기한이 결제 도중에 지났을 때 실제 서버에서 본 현상) */
  timeoutAfterIncluded?: boolean;
  now?: () => number;
}

export class MockHspClient extends BaseHspClient {
  readonly mode = "mock" as const;
  private flows = new Map<string, Flow>();
  private seq = 0;
  private failNext = false;
  private stepMs: number;
  private feeRaw: bigint;
  private invalidAfterSafe: boolean;
  private timeoutAfterIncluded: boolean;
  private now: () => number;

  constructor(opts: MockHspOptions = {}) {
    super();
    this.stepMs = opts.stepMs ?? Number(process.env.MOCK_HSP_STEP_MS ?? 300);
    this.feeRaw = opts.feeRaw ?? 0n;
    this.invalidAfterSafe = opts.invalidAfterSafe ?? process.env.MOCK_HSP_INVALID_AFTER_SAFE === "1";
    this.timeoutAfterIncluded = opts.timeoutAfterIncluded ?? process.env.MOCK_HSP_TIMEOUT_AFTER_INCLUDED === "1";
    this.now = opts.now ?? Date.now;
  }

  /** 다음에 제출되는 결제를 실패 상태로 만든다 */
  failNextPayment() {
    this.failNext = true;
  }

  inputSchema(tool: HspTool): ToolSchema {
    return SCHEMAS[tool];
  }

  async close() {}

  async call(tool: HspTool, args: Json): Promise<Json> {
    const schema = SCHEMAS[tool];
    for (const k of schema.required ?? []) {
      if (args[k] === undefined) throw new HspError(`[mock] ${tool}: ${k} 누락`, tool, 40000);
    }
    const known = Object.keys(schema.properties ?? {});
    for (const k of Object.keys(args)) {
      if (!known.includes(k)) throw new HspError(`[mock] ${tool}: 스키마에 없는 인자 ${k}`, tool, 40000);
    }
    const res = this.dispatch(tool, args);
    return { mock: true, ...res };
  }

  private flow(tool: string, id: unknown): Flow {
    const f = this.flows.get(String(id));
    if (!f) throw new HspError(`[mock] ${tool}: 없는 flow_id ${String(id)}`, tool, 40400);
    return f;
  }

  private dispatch(tool: HspTool, a: Json): Json {
    switch (tool) {
      case "get_chain_config":
        return {
          networks: [{ chain_id: MOCK_CHAIN_ID, name: MOCK_NETWORK, display_name: "Ethereum Sepolia (mock)", is_testnet: true }],
          tokens: [
            {
              address: MOCK_TOKEN,
              chain_id: MOCK_CHAIN_ID,
              decimals: 6,
              name: "USDC",
              symbol: "USDC",
              payment_protocol: "eip3009",
              version: "2",
            },
          ],
        };

      case "create_order": {
        const cart = a.cart_mandate as any;
        const details = cart?.contents?.payment_request?.details;
        const method = cart?.contents?.payment_request?.method_data?.[0]?.data;
        const total = details?.total?.amount;
        if (!details?.id || !total || !method) throw new HspError("[mock] create_order: cart_mandate 형식 오류", tool, 40001);
        if (total.currency !== "USD") throw new HspError("[mock] create_order: 통화는 USD만 가능", tool, 40001);
        if (Number(method.chain_id) !== MOCK_CHAIN_ID || String(method.contract_address).toLowerCase() !== MOCK_TOKEN.toLowerCase()) {
          throw new HspError("[mock] create_order: get_chain_config에 없는 토큰", tool, 40001);
        }
        const amountRaw = parseUsd(String(total.value));
        if (amountRaw <= 0n) throw new HspError("[mock] create_order: 금액이 0 이하", tool, 40001);
        for (const f of this.flows.values()) {
          if (f.merchantName === a.merchant_name && f.paymentRequestId === details.id) {
            throw new HspError("[mock] create_order: payment_request_id 중복", tool, 40900);
          }
        }
        const n = ++this.seq;
        const f: Flow = {
          flowId: `mock-flow-${n}-${rand()}`,
          paymentRequestId: String(details.id),
          merchantName: String(a.merchant_name),
          payTo: String(a.pay_to), // 서버가 pay_to 인자로 덮어쓴다
          amountRaw,
          createdAt: this.now(),
        };
        this.flows.set(f.flowId, f);
        return {
          flow_id: f.flowId,
          merchant_name: f.merchantName,
          payment_request_id: f.paymentRequestId,
          payment_url: `https://mock.invalid/checkout/${f.flowId}`,
        };
      }

      case "get_order": {
        const f = this.flow(tool, a.flow_id);
        return {
          flow_id: f.flowId,
          payment_request_id: f.paymentRequestId,
          merchant_name: f.merchantName,
          pay_to: f.payTo,
          amount_raw: f.amountRaw.toString(),
          status: this.status(f) ?? "order-created",
        };
      }

      case "estimate_fee":
        return { payment_request_id: a.payment_request_id, gas_fee_raw: this.feeRaw.toString() };

      case "prepare_payment": {
        const f = this.flow(tool, a.flow_id);
        if (f.submittedAt) throw new HspError("[mock] prepare_payment: 이미 제출된 주문", tool, 40900);
        if (a.protocol !== "eip3009") {
          throw new HspError(`[mock] prepare_payment: 이 토큰의 payment_protocol과 다름 (${String(a.protocol)})`, tool, 40002);
        }
        const t = this.now();
        const expiresAt = t + QUOTE_TTL_MS;
        const totalRaw = f.amountRaw + this.feeRaw;
        const authorization = {
          from: String(a.payer),
          to: f.payTo,
          value: totalRaw.toString(),
          validAfter: "0",
          validBefore: Math.floor(expiresAt / 1000).toString(),
          nonce: `0x${rand(64)}`,
        };
        const typedData: Json = {
          domain: { name: "USDC", version: "2", chainId: MOCK_CHAIN_ID, verifyingContract: MOCK_TOKEN },
          types: {
            TransferWithAuthorization: [
              { name: "from", type: "address" },
              { name: "to", type: "address" },
              { name: "value", type: "uint256" },
              { name: "validAfter", type: "uint256" },
              { name: "validBefore", type: "uint256" },
              { name: "nonce", type: "bytes32" },
            ],
          },
          primaryType: "TransferWithAuthorization",
          message: authorization,
        };
        const cartHash = `mock-cart-${rand(16)}`;
        f.quote = { cartHash, payer: String(a.payer), expiresAt, typedData, totalRaw };
        f.signature = undefined;
        f.mandate = undefined;
        return {
          flow_id: f.flowId,
          expires_at: new Date(expiresAt).toISOString(),
          token_total_raw: totalRaw.toString(),
          eip712: typedData,
          payment_payload: { x402Version: 2, mock: true, payload: { signature: "", authorization } },
          payment_mandate_contents: { mock: true, payment_mandate_id: f.paymentRequestId, flow_id: f.flowId },
          cart_hash: cartHash,
        };
      }

      case "finalize_payment": {
        const f = [...this.flows.values()].find((x) => x.quote?.cartHash === a.cart_hash);
        if (!f?.quote) throw new HspError("[mock] finalize_payment: cart_hash에 해당하는 견적이 없음", tool, 40004);
        this.liveQuote(tool, f);
        f.signature = String(a.signature);
        f.mandate = JSON.stringify({
          payment_mandate: {
            mock: true,
            payment_mandate_contents: a.payment_mandate_contents,
            flow_id: f.flowId,
            signature: f.signature,
          },
        });
        return { payment_mandate_json: f.mandate };
      }

      case "submit_payment": {
        const f = [...this.flows.values()].find((x) => x.mandate !== undefined && x.mandate === a.payment_mandate_json);
        if (!f) throw new HspError("[mock] submit_payment: payment_mandate_json이 finalize 결과와 다름", tool, 40003);
        if (f.submittedAt) throw new HspError("[mock] submit_payment: 이미 제출됨", tool, 40900);
        this.liveQuote(tool, f);
        f.submittedAt = this.now();
        f.txHash = `mock-tx-0x${rand(64)}`;
        f.fail = this.failNext;
        this.failNext = false;
        return { flow_id: f.flowId, status: "payment-submitted", tx_hash: f.txHash };
      }

      case "query_payment": {
        const f =
          a.flow_id !== undefined
            ? this.flow(tool, a.flow_id)
            : [...this.flows.values()].find((x) => x.paymentRequestId === a.payment_request_id);
        if (!f) throw new HspError("[mock] query_payment: flow_id 또는 payment_request_id가 필요", tool, 40400);
        if (a.expected_merchant_name !== f.merchantName) {
          throw new HspError("[mock] query_payment: expected_merchant_name 불일치", tool, 40300);
        }
        if (this.invalidAfterSafe && this.status(f) === "payment-finalized") {
          throw new HspError("[mock] gateway code 30001: payment invalid", tool, 30001);
        }
        if (this.timeoutAfterIncluded && ["payment-safe", "payment-finalized"].includes(this.status(f) ?? "")) {
          // 실제 서버는 이 오류를 코드 필드 없이 문장으로만 준다
          throw new HspError("[mock] gateway code 10003: payment timeout", tool);
        }
        return {
          flow_id: f.flowId,
          payment_request_id: f.paymentRequestId,
          merchant_name: f.merchantName,
          status: this.status(f) ?? "order-created",
          payer: f.quote?.payer ?? null,
          pay_to: f.payTo,
          token_total_raw: (f.quote?.totalRaw ?? f.amountRaw).toString(),
          tx_hash: f.txHash ?? null,
        };
      }
    }
  }

  private liveQuote(tool: string, f: Flow): Quote {
    const q = f.quote;
    if (!q) throw new HspError(`[mock] ${tool}: 견적이 없음`, tool, 40004);
    if (this.now() > q.expiresAt) {
      throw new HspError(`[mock] ${tool}: 견적 만료`, tool, HSP_ERR_QUOTE_EXPIRED);
    }
    return q;
  }

  private status(f: Flow): string | undefined {
    if (f.submittedAt === undefined) return undefined;
    const steps = Math.floor((this.now() - f.submittedAt) / this.stepMs);
    if (f.fail && steps >= 1) return "payment-failed";
    return PAYMENT_STATUS_ORDER[Math.min(steps, PAYMENT_STATUS_ORDER.length - 1)];
  }

  /** 실제 게이트웨이의 결제 기록(GET /api/v1/payment/flow/{id})과 같은 모양의 모의 기록 */
  gatewayRecord(flowId: string): Json {
    const f = this.flow("gateway.payment_flow", flowId);
    const total = f.quote?.totalRaw ?? f.amountRaw;
    const dec = (raw: bigint) => `${raw / 1_000_000n}.${(raw % 1_000_000n).toString().padStart(6, "0")}`.replace(/\.?0+$/, "");
    const status = this.status(f) ?? "payment-required";
    return {
      mock: true,
      payment_request_id: f.paymentRequestId,
      status,
      status_reason: status === "payment-finalized" ? "Block finalized (mock)" : undefined,
      payer_address: f.quote?.payer ?? "",
      to_pay_address: f.payTo,
      token_address: MOCK_TOKEN.toLowerCase(),
      pay_amount: dec(total),
      usd_amount: dec(f.amountRaw),
      tx_signature: f.txHash ?? "",
    };
  }

  /** 테스트용: 제출된 결제의 (모의) 거래 해시 */
  txHashOf(flowId: string): string | undefined {
    return this.flows.get(flowId)?.txHash;
  }

  /** 테스트용: 서명이 실제로 payer의 것인지 확인한다 */
  async verifySignature(flowId: string): Promise<boolean> {
    const f = this.flow("verify", flowId);
    if (!f.quote || !f.signature) return false;
    const signer = await recoverTypedDataAddress({
      ...(f.quote.typedData as any),
      signature: f.signature as Hex,
    });
    return signer.toLowerCase() === f.quote.payer.toLowerCase();
  }
}

function rand(len = 8): string {
  let s = "";
  while (s.length < len) s += Math.floor(Math.random() * 16).toString(16);
  return s;
}

/** "2", "2.50" 같은 USD 금액을 6자리 정수로 */
export function parseUsd(s: string): bigint {
  const m = /^(\d+)(?:\.(\d{1,6}))?$/.exec(s.trim());
  if (!m) throw new HspError(`금액 형식 오류: ${s}`, "create_order", 40001);
  return BigInt(m[1]!) * 1_000_000n + BigInt((m[2] ?? "").padEnd(6, "0") || "0");
}
