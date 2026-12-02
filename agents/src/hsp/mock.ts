/**
 * Mock HSP implementation. No real payment happens.
 * Every identifier contains "mock" and every response carries mock: true.
 *
 * The input schemas have the same shape as the real HSP MCP server (queried 2026-12-01).
 * The response shapes may differ from the real server (only the fields flow.ts uses are matched).
 *
 * - After submission the status moves over time: submitted → verified → processing → included → safe → finalized.
 * - A quote expires after 5 minutes (error code 30043).
 * - failNextPayment() simulates a failed status.
 */
import { appendFileSync, existsSync, readFileSync } from "node:fs";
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
/** Test USDC address from the organizers' guide. In mock mode it is for display only; no transfer happens. */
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
  /** Time it takes for the status to advance one step (ms) */
  stepMs?: number;
  /** Fee added on top of the order amount (6-decimal integer). Default 0 */
  feeRaw?: bigint;
  /** From the point of finality on, queries fail with "gateway code 30001: payment invalid" (seen on the real server) */
  invalidAfterSafe?: boolean;
  /** From payment-safe on, queries fail with "gateway code 10003: payment timeout" (seen on the real server when the order expiry passed mid-payment) */
  timeoutAfterIncluded?: boolean;
  /**
   * Keeps submitted payments in this file. A real server still knows a payment in a later process; the mock's memory
   * does not outlive its own. With this file, a scene run on its own can still look up the payments of an earlier run.
   */
  stateFile?: string;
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
  private stateFile?: string;
  private now: () => number;

  constructor(opts: MockHspOptions = {}) {
    super();
    this.stateFile = opts.stateFile;
    if (this.stateFile && existsSync(this.stateFile)) {
      for (const line of readFileSync(this.stateFile, "utf8").split("\n")) {
        if (!line.trim()) continue;
        try {
          const f = JSON.parse(line);
          this.flows.set(f.flowId, {
            flowId: f.flowId,
            paymentRequestId: f.paymentRequestId,
            merchantName: f.merchantName,
            payTo: f.payTo,
            amountRaw: BigInt(f.amountRaw),
            createdAt: f.submittedAt,
            submittedAt: f.submittedAt,
            txHash: f.txHash,
            fail: Boolean(f.fail),
            // Only what a lookup needs. The signed data of an earlier process is not kept.
            quote: { cartHash: "", payer: f.payer, expiresAt: 0, typedData: {}, totalRaw: BigInt(f.totalRaw) },
          });
        } catch {
          /* skip a broken line */
        }
      }
    }
    this.stepMs = opts.stepMs ?? Number(process.env.MOCK_HSP_STEP_MS ?? 300);
    this.feeRaw = opts.feeRaw ?? 0n;
    this.invalidAfterSafe = opts.invalidAfterSafe ?? process.env.MOCK_HSP_INVALID_AFTER_SAFE === "1";
    this.timeoutAfterIncluded = opts.timeoutAfterIncluded ?? process.env.MOCK_HSP_TIMEOUT_AFTER_INCLUDED === "1";
    this.now = opts.now ?? Date.now;
  }

  /** Puts the next submitted payment into a failed status */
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
      if (args[k] === undefined) throw new HspError(`[mock] ${tool}: missing ${k}`, tool, 40000);
    }
    const known = Object.keys(schema.properties ?? {});
    for (const k of Object.keys(args)) {
      if (!known.includes(k)) throw new HspError(`[mock] ${tool}: argument ${k} is not in the schema`, tool, 40000);
    }
    const res = this.dispatch(tool, args);
    return { mock: true, ...res };
  }

  private flow(tool: string, id: unknown): Flow {
    const f = this.flows.get(String(id));
    if (!f) throw new HspError(`[mock] ${tool}: unknown flow_id ${String(id)}`, tool, 40400);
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
        if (!details?.id || !total || !method) throw new HspError("[mock] create_order: malformed cart_mandate", tool, 40001);
        if (total.currency !== "USD") throw new HspError("[mock] create_order: the currency must be USD", tool, 40001);
        if (Number(method.chain_id) !== MOCK_CHAIN_ID || String(method.contract_address).toLowerCase() !== MOCK_TOKEN.toLowerCase()) {
          throw new HspError("[mock] create_order: token not in get_chain_config", tool, 40001);
        }
        const amountRaw = parseUsd(String(total.value));
        if (amountRaw <= 0n) throw new HspError("[mock] create_order: amount is 0 or less", tool, 40001);
        for (const f of this.flows.values()) {
          if (f.merchantName === a.merchant_name && f.paymentRequestId === details.id) {
            throw new HspError("[mock] create_order: duplicate payment_request_id", tool, 40900);
          }
        }
        const n = ++this.seq;
        const f: Flow = {
          flowId: `mock-flow-${n}-${rand()}`,
          paymentRequestId: String(details.id),
          merchantName: String(a.merchant_name),
          payTo: String(a.pay_to), // the server overwrites it with the pay_to argument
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
          // Same place as on the real server. The mock's fee is added on top of the order amount, so the payer bears it.
          gas_fee_configs: [{ gas_fee_advanced: false, network: MOCK_NETWORK }],
          status: this.status(f) ?? "order-created",
        };
      }

      case "estimate_fee":
        return { payment_request_id: a.payment_request_id, gas_fee_raw: this.feeRaw.toString() };

      case "prepare_payment": {
        const f = this.flow(tool, a.flow_id);
        if (f.submittedAt) throw new HspError("[mock] prepare_payment: order already submitted", tool, 40900);
        if (a.protocol !== "eip3009") {
          throw new HspError(`[mock] prepare_payment: differs from this token's payment_protocol (${String(a.protocol)})`, tool, 40002);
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
        if (!f?.quote) throw new HspError("[mock] finalize_payment: no quote for this cart_hash", tool, 40004);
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
        if (!f) throw new HspError("[mock] submit_payment: payment_mandate_json differs from the finalize result", tool, 40003);
        if (f.submittedAt) throw new HspError("[mock] submit_payment: already submitted", tool, 40900);
        this.liveQuote(tool, f);
        f.submittedAt = this.now();
        f.txHash = `mock-tx-0x${rand(64)}`;
        f.fail = this.failNext;
        this.failNext = false;
        if (this.stateFile) {
          const kept = {
            flowId: f.flowId,
            paymentRequestId: f.paymentRequestId,
            merchantName: f.merchantName,
            payTo: f.payTo,
            amountRaw: f.amountRaw.toString(),
            payer: f.quote?.payer ?? "",
            totalRaw: (f.quote?.totalRaw ?? f.amountRaw).toString(),
            submittedAt: f.submittedAt,
            txHash: f.txHash,
            fail: f.fail,
          };
          appendFileSync(this.stateFile, JSON.stringify(kept) + "\n");
        }
        return { flow_id: f.flowId, status: "payment-submitted", tx_hash: f.txHash };
      }

      case "query_payment": {
        const f =
          a.flow_id !== undefined
            ? this.flow(tool, a.flow_id)
            : [...this.flows.values()].find((x) => x.paymentRequestId === a.payment_request_id);
        if (!f) throw new HspError("[mock] query_payment: flow_id or payment_request_id is required", tool, 40400);
        if (a.expected_merchant_name !== f.merchantName) {
          throw new HspError("[mock] query_payment: expected_merchant_name mismatch", tool, 40300);
        }
        if (this.invalidAfterSafe && this.status(f) === "payment-finalized") {
          throw new HspError("[mock] gateway code 30001: payment invalid", tool, 30001);
        }
        if (this.timeoutAfterIncluded && ["payment-safe", "payment-finalized"].includes(this.status(f) ?? "")) {
          // The real server gives this error as a sentence only, without a code field
          throw new HspError("[mock] gateway code 10003: payment timeout", tool);
        }
        return {
          flow_id: f.flowId,
          payment_request_id: f.paymentRequestId,
          merchant_name: f.merchantName,
          expected_merchant_name: a.expected_merchant_name,
          // A different name is refused above, so a response always carries a verified attribution
          attribution_verified: true,
          network: MOCK_NETWORK,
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
    if (!q) throw new HspError(`[mock] ${tool}: no quote`, tool, 40004);
    if (this.now() > q.expiresAt) {
      throw new HspError(`[mock] ${tool}: quote expired`, tool, HSP_ERR_QUOTE_EXPIRED);
    }
    return q;
  }

  private status(f: Flow): string | undefined {
    if (f.submittedAt === undefined) return undefined;
    const steps = Math.floor((this.now() - f.submittedAt) / this.stepMs);
    if (f.fail && steps >= 1) return "payment-failed";
    return PAYMENT_STATUS_ORDER[Math.min(steps, PAYMENT_STATUS_ORDER.length - 1)];
  }

  /** Mock record with the same shape as the real gateway payment record (GET /api/v1/payment/flow/{id}) */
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

  /** For tests: the (mock) transaction hash of a submitted payment */
  txHashOf(flowId: string): string | undefined {
    return this.flows.get(flowId)?.txHash;
  }

  /** For tests: checks that the signature really is the payer's */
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

/** USD amount such as "2" or "2.50" to a 6-decimal integer */
export function parseUsd(s: string): bigint {
  const m = /^(\d+)(?:\.(\d{1,6}))?$/.exec(s.trim());
  if (!m) throw new HspError(`Malformed amount: ${s}`, "create_order", 40001);
  return BigInt(m[1]!) * 1_000_000n + BigInt((m[2] ?? "").padEnd(6, "0") || "0");
}
