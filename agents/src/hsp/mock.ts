/**
 * HSP 모의 구현. 실제 결제는 일어나지 않는다.
 * 모든 식별자에 "mock"이 들어가고, 모든 응답에 mock: true가 붙는다.
 *
 * - 상태는 제출 뒤 시간에 따라 submitted → verified → included → safe → finalized로 바뀐다.
 * - 견적은 5분 뒤 만료된다 (오류 코드 30043).
 * - failNextPayment()로 실패 상태를 흉내 낸다.
 */
import { recoverTypedDataAddress, type Hex } from "viem";
import {
  BaseHspClient,
  HSP_ERR_QUOTE_EXPIRED,
  HspError,
  PAYMENT_STATUS_ORDER,
  type HspTool,
  type Json,
  type ToolSchema,
} from "./client.js";

const str = { type: "string" };
const SCHEMAS: Record<HspTool, ToolSchema> = {
  get_chain_config: { type: "object", properties: {}, required: [] },
  create_order: {
    type: "object",
    properties: { merchant_name: str, pay_to: str, amount: str, currency: str, description: str },
    required: ["merchant_name", "pay_to", "amount", "currency"],
  },
  get_order: { type: "object", properties: { flow_id: str }, required: ["flow_id"] },
  estimate_fee: { type: "object", properties: { flow_id: str, protocol: str }, required: ["flow_id"] },
  prepare_payment: {
    type: "object",
    properties: { flow_id: str, payer: str, protocol: str },
    required: ["flow_id", "payer", "protocol"],
  },
  finalize_payment: {
    type: "object",
    properties: { flow_id: str, quote_id: str, signature: str },
    required: ["flow_id", "quote_id", "signature"],
  },
  submit_payment: {
    type: "object",
    properties: { flow_id: str, payment_mandate_json: str },
    required: ["flow_id", "payment_mandate_json"],
  },
  query_payment: {
    type: "object",
    properties: { flow_id: str, expected_merchant_name: str },
    required: ["flow_id", "expected_merchant_name"],
  },
};

export const MOCK_NETWORK = "mock-ethereum-sepolia";
export const MOCK_CHAIN_ID = 11155111;
/** 주최 측 안내의 테스트 USDC 주소. mock에서는 표시용일 뿐 전송은 일어나지 않는다. */
export const MOCK_TOKEN = "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238";
const QUOTE_TTL_MS = 5 * 60 * 1000;

interface Quote {
  id: string;
  payer: string;
  expiresAt: number;
  typedData: Json;
}

interface Flow {
  flowId: string;
  paymentRequestId: string;
  merchantName: string;
  payTo: string;
  amountRaw: bigint;
  currency: string;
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
  now?: () => number;
}

export class MockHspClient extends BaseHspClient {
  readonly mode = "mock" as const;
  private flows = new Map<string, Flow>();
  private seq = 0;
  private failNext = false;
  private stepMs: number;
  private now: () => number;

  constructor(opts: MockHspOptions = {}) {
    super();
    this.stepMs = opts.stepMs ?? Number(process.env.MOCK_HSP_STEP_MS ?? 300);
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
          network: MOCK_NETWORK,
          chain_id: MOCK_CHAIN_ID,
          token: { symbol: "USDC", address: MOCK_TOKEN, decimals: 6 },
          protocols: ["eip3009"],
        };

      case "create_order": {
        const amountRaw = parseUsd(String(a.amount));
        if (amountRaw <= 0n) throw new HspError("[mock] create_order: 금액이 0 이하", tool, 40001);
        const n = ++this.seq;
        const f: Flow = {
          flowId: `mock-flow-${n}-${rand()}`,
          paymentRequestId: `mock-pr-${n}`,
          merchantName: String(a.merchant_name),
          payTo: String(a.pay_to),
          amountRaw,
          currency: String(a.currency),
          createdAt: this.now(),
        };
        this.flows.set(f.flowId, f);
        return { flow_id: f.flowId, payment_request_id: f.paymentRequestId, status: "order-created" };
      }

      case "get_order": {
        const f = this.flow(tool, a.flow_id);
        return {
          flow_id: f.flowId,
          payment_request_id: f.paymentRequestId,
          merchant_name: f.merchantName,
          pay_to: f.payTo,
          token_total_raw: f.amountRaw.toString(),
          currency: f.currency,
          status: this.status(f) ?? "order-created",
        };
      }

      case "estimate_fee": {
        const f = this.flow(tool, a.flow_id);
        return { flow_id: f.flowId, fee_raw: "0", token_total_raw: f.amountRaw.toString() };
      }

      case "prepare_payment": {
        const f = this.flow(tool, a.flow_id);
        if (f.submittedAt) throw new HspError("[mock] prepare_payment: 이미 제출된 주문", tool, 40900);
        if (a.protocol !== "eip3009") {
          throw new HspError(`[mock] prepare_payment: 지원하지 않는 protocol ${String(a.protocol)}`, tool, 40002);
        }
        const t = this.now();
        const expiresAt = t + QUOTE_TTL_MS;
        const typedData: Json = {
          domain: { name: "MockUSDC", version: "2", chainId: MOCK_CHAIN_ID, verifyingContract: MOCK_TOKEN },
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
          message: {
            from: String(a.payer),
            to: f.payTo,
            value: f.amountRaw.toString(),
            validAfter: "0",
            validBefore: Math.floor(expiresAt / 1000).toString(),
            nonce: `0x${rand(64)}`,
          },
        };
        f.quote = { id: `mock-quote-${rand()}`, payer: String(a.payer), expiresAt, typedData };
        f.signature = undefined;
        f.mandate = undefined;
        return {
          flow_id: f.flowId,
          quote_id: f.quote.id,
          expires_at: new Date(expiresAt).toISOString(),
          payer: f.quote.payer,
          pay_to: f.payTo,
          token_total_raw: f.amountRaw.toString(),
          protocol: "eip3009",
          eip712: typedData,
        };
      }

      case "finalize_payment": {
        const f = this.flow(tool, a.flow_id);
        const q = this.liveQuote(tool, f, a.quote_id);
        f.signature = String(a.signature);
        f.mandate = JSON.stringify({
          mock: true,
          flow_id: f.flowId,
          quote_id: q.id,
          payer: q.payer,
          pay_to: f.payTo,
          token_total_raw: f.amountRaw.toString(),
          signature: f.signature,
        });
        return { flow_id: f.flowId, payment_mandate_json: f.mandate };
      }

      case "submit_payment": {
        const f = this.flow(tool, a.flow_id);
        if (f.submittedAt) throw new HspError("[mock] submit_payment: 이미 제출됨", tool, 40900);
        if (!f.mandate || a.payment_mandate_json !== f.mandate) {
          throw new HspError("[mock] submit_payment: payment_mandate_json이 finalize 결과와 다름", tool, 40003);
        }
        this.liveQuote(tool, f, f.quote?.id);
        f.submittedAt = this.now();
        f.txHash = `mock-tx-0x${rand(64)}`;
        f.fail = this.failNext;
        this.failNext = false;
        return { flow_id: f.flowId, status: "payment-submitted", tx_hash: f.txHash };
      }

      case "query_payment": {
        const f = this.flow(tool, a.flow_id);
        if (a.expected_merchant_name !== f.merchantName) {
          throw new HspError("[mock] query_payment: expected_merchant_name 불일치", tool, 40300);
        }
        return {
          flow_id: f.flowId,
          payment_request_id: f.paymentRequestId,
          merchant_name: f.merchantName,
          status: this.status(f) ?? "order-created",
          payer: f.quote?.payer ?? null,
          pay_to: f.payTo,
          token_total_raw: f.amountRaw.toString(),
          tx_hash: f.txHash ?? null,
        };
      }
    }
  }

  private liveQuote(tool: string, f: Flow, quoteId: unknown): Quote {
    const q = f.quote;
    if (!q || q.id !== quoteId) throw new HspError(`[mock] ${tool}: 견적이 없거나 다름`, tool, 40004);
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
