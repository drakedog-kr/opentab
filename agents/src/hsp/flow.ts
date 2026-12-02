/**
 * HSP payment procedure (docs/SPEC.md, section 5). Argument formats follow the input schemas of the real HSP MCP server.
 *
 * Seller side: createOrder -> (buyer pays) -> waitFinalized -> ledger record
 * Buyer side: payOrder = prepare -> [verify] -> [approve] -> sign -> finalize -> [approve] -> submit
 *
 * buildArgs() builds the arguments to match the queried schema. Responses are passed to the next step unmodified.
 */
import { randomBytes } from "node:crypto";
import { keccak256, parseUnits, toHex, type Hex, type LocalAccount } from "viem";
import type { ApproveFn } from "../approve.js";
import type { LogFn } from "../log.js";
import { rpcTokenBalance, type ChainVerifier, type TokenBalanceFn } from "./chainFinality.js";
import { formatUsdc } from "../policy.js";
import {
  FAILED_STATUS,
  FINAL_STATUS,
  HSP_ERR_QUOTE_EXPIRED,
  HspError,
  KNOWN_STATUSES,
  TIMEOUT_STATUS,
  buildArgs,
  pick,
  selectPayToken,
  type ChainToken,
  type HspClient,
  type Json,
} from "./client.js";

export interface PaymentRef {
  /** Raw text. In mock mode it shows that it is a mock, e.g. "hsp:mock:mock-flow-..." */
  raw: string;
  /** bytes32 written to the ledger = keccak256(raw text) */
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
  /** Payment network and token (from get_chain_config) */
  network: string;
  chainId: number;
  token: string;
  tokenSymbol: string;
  protocol: string;
  /** Payment page URL returned by create_order (where the HSP gateway is) */
  paymentUrl?: string;
  /** Order expiry (cart_expiry). Once it passes, HSP treats this order as "payment timeout" */
  expiresAt?: string;
}

const X402 = "https://www.x402.org/";
const CART_TTL_MS = 2 * 60 * 60 * 1000;
/**
 * At submission time at least this much must remain before the order expires (finality takes about 20 minutes).
 * Once the expiry passes, HSP's order lookup returns an error even while the payment is progressing on chain.
 */
export const ORDER_MIN_REMAINING_MS = 30 * 60 * 1000;

/** 6-decimal integer to a USD string. "2.00" for whole cents; for finer amounts, as many digits as needed */
export function usdString(raw: bigint): string {
  if (raw % 10_000n === 0n) {
    const cents = raw / 10_000n;
    return `${cents / 100n}.${(cents % 100n).toString().padStart(2, "0")}`;
  }
  return formatUsdc(raw);
}

const sameAddr = (a: unknown, b: unknown) => String(a).toLowerCase() === String(b).toLowerCase();

/** Seller side: checks the network and token, then creates the order (CartMandate). */
export async function createOrder(
  hsp: HspClient,
  p: { merchantName: string; payTo: string; amountRaw: bigint; description?: string },
  log: LogFn,
  actor: string,
): Promise<Order> {
  const config = await hsp.getChainConfig(buildArgs("get_chain_config", hsp.inputSchema("get_chain_config"), {}));
  const { token, network } = selectPayToken(config);
  if (Number(token.decimals) !== 6) {
    throw new HspError(`The payment token does not have 6 decimals (${token.decimals}). The ledger uses 6-decimal USD units.`, "get_chain_config");
  }
  log(actor, "hsp.get_chain_config", `[HSP ${hsp.mode}] Payment method confirmed: ${token.symbol} on ${network.display_name ?? network.name} (${token.payment_protocol})`, {
    hsp: hsp.mode,
    network: network.name,
    chain_id: token.chain_id,
    token: token.address,
    protocol: token.payment_protocol,
  });

  const id = `${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;
  const usd = usdString(p.amountRaw);
  const amount = { currency: "USD", value: usd };
  const paymentRequestId = `PAY-${id}`;
  const cartExpiry = new Date(Date.now() + CART_TTL_MS).toISOString();
  // merchant_authorization is left out. The server overwrites merchant_name and signs.
  const cartMandate = {
    contents: {
      id: `ORDER-${id}`,
      user_cart_confirmation_required: true,
      cart_expiry: cartExpiry,
      payment_request: {
        method_data: [
          {
            supported_methods: X402,
            data: {
              x402Version: 2,
              network: network.name,
              chain_id: Number(token.chain_id),
              contract_address: token.address,
              pay_to: p.payTo,
              coin: token.symbol,
            },
          },
        ],
        details: {
          id: paymentRequestId,
          display_items: [{ label: p.description ?? "Order", amount }],
          total: { label: "Total", amount },
        },
      },
    },
  };

  const args = buildArgs("create_order", hsp.inputSchema("create_order"), {
    merchant_name: p.merchantName,
    pay_to: p.payTo,
    cart_mandate: cartMandate,
  });
  const res = await hsp.createOrder(args);
  const order: Order = {
    flowId: String(pick("create_order", res, "flow_id")),
    // details.id becomes the payment_request_id (per the tool description). If the response has one, that value is used.
    paymentRequestId: String(res.payment_request_id ?? paymentRequestId),
    amountRaw: p.amountRaw,
    payTo: p.payTo,
    merchantName: p.merchantName,
    mode: hsp.mode,
    network: network.name,
    chainId: Number(token.chain_id),
    token: token.address,
    tokenSymbol: token.symbol,
    protocol: token.payment_protocol,
    paymentUrl: typeof res.payment_url === "string" ? res.payment_url : undefined,
    expiresAt: cartExpiry,
  };
  log(actor, "hsp.create_order", `[HSP ${hsp.mode}] Order created: ${usd} USD, flow_id ${order.flowId}`, {
    hsp: hsp.mode,
    flow_id: order.flowId,
    payment_request_id: order.paymentRequestId,
    args,
    response: res,
  });
  return order;
}

/**
 * Before signing, checks that the EIP-712 data to sign matches the values known here.
 * If the pay-to address, payer address, amount, token contract or chain differs in any way, nothing is signed.
 */
export function checkTypedData(
  eip712: any,
  want: { protocol: string; payer: string; payTo: string; token: ChainToken; totalRaw: bigint },
): void {
  const fail = (why: string) => {
    throw new TypedDataMismatch(`The data to sign differs from what was expected: ${why}. Not signing.`);
  };
  const { domain, message, primaryType } = eip712 ?? {};
  if (!domain || !message || !primaryType) fail("one of domain, message, primaryType is missing");
  if (Number(domain.chainId) !== Number(want.token.chain_id)) fail(`chainId ${domain.chainId} (expected ${want.token.chain_id})`);

  if (want.protocol === "eip3009") {
    if (!/^(Transfer|Receive)WithAuthorization$/.test(primaryType)) fail(`primaryType ${primaryType}`);
    if (!sameAddr(domain.verifyingContract, want.token.address)) fail(`token contract ${domain.verifyingContract}`);
    if (!sameAddr(message.from, want.payer)) fail(`payer address ${message.from}`);
    if (!sameAddr(message.to, want.payTo)) fail(`pay-to address ${message.to} (expected ${want.payTo})`);
    if (BigInt(message.value) !== want.totalRaw) fail(`amount ${message.value} (token_total_raw ${want.totalRaw})`);
    return;
  }
  if (want.protocol === "permit2") {
    if (!/^Permit(Witness)?TransferFrom$/.test(primaryType)) fail(`primaryType ${primaryType}`);
    if (!sameAddr(message.permitted?.token, want.token.address)) fail(`token contract ${message.permitted?.token}`);
    if (BigInt(message.permitted?.amount ?? -1) !== want.totalRaw) fail(`amount ${message.permitted?.amount}`);
    if (!sameAddr(message.spender, want.token.permit2_spender)) fail(`spender ${message.spender} (expected ${want.token.permit2_spender})`);
    return;
  }
  fail(`unknown payment protocol ${want.protocol}`);
}

export class TypedDataMismatch extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TypedDataMismatch";
  }
}

export interface PayParams {
  flowId: string;
  account: LocalAccount;
  /** Pay-to address the buyer knows. If the data to sign differs from it, the payment stops */
  expectedPayTo: string;
  /** Order amount the buyer agreed to */
  amountRaw: bigint;
  /** How much fee on top of the order amount (gas paid on the payer's behalf, etc.) is tolerated */
  maxFeeRaw: bigint;
  /** Order expiry. If approval is late and little time remains before it, OrderStale is thrown without signing or submitting */
  expiresAt?: string;
  /** Team name (merchant_name) the buyer expects on the order. If HSP holds the order under another name, nothing is signed */
  expectedMerchantName?: string;
  /**
   * Reads the payer's balance of the payment token. In live mode the payment chain is read when this is not given.
   * In mock mode no token moves, so the balance is checked only when a reader is given.
   */
  tokenBalance?: TokenBalanceFn;
  approve: ApproveFn;
  log: LogFn;
  actor: string;
}

export const DEFAULT_MAX_FEE_RAW = BigInt(Math.round(Number(process.env.MAX_HSP_FEE_USDC ?? "0.5") * 1_000_000));

/** What HSP holds about an order before it is paid: the team it is attributed to and who bears the network fee */
export interface OrderInfo {
  merchantName?: string;
  /** gas_fee_advanced of the order's network. true: the platform advances the network fee. false: the payer bears it, inside the total */
  gasFeeAdvanced?: boolean;
}

/**
 * Reads the order back from HSP (get_order). The HSP guide says the network-fee treatment is taken from the order's
 * gas_fee_advanced field, not inferred. A field the response does not carry stays undefined and is shown as unavailable.
 */
export async function readOrderInfo(hsp: HspClient, flowId: string, network: string, log: LogFn, actor: string): Promise<OrderInfo> {
  const tag = `[HSP ${hsp.mode}]`;
  let res: Json;
  try {
    res = await hsp.getOrder(buildArgs("get_order", hsp.inputSchema("get_order"), { flow_id: flowId }));
  } catch (e) {
    // The actual error is shown. Nothing is assumed in place of the missing values.
    log(actor, "hsp.get_order.error", `${tag} get_order failed (${(e as Error).message.split("\n")[0]}). Team name and network-fee treatment are unavailable`, {
      hsp: hsp.mode,
      flow_id: flowId,
      error: (e as Error).message,
    });
    return {};
  }
  const configs = Array.isArray(res.gas_fee_configs) ? (res.gas_fee_configs as Json[]) : [];
  const cfg = configs.find((c) => c.network === network) ?? (configs.length === 1 ? configs[0] : undefined);
  const advanced = cfg?.gas_fee_advanced ?? res.gas_fee_advanced;
  const info: OrderInfo = {
    merchantName: typeof res.merchant_name === "string" ? res.merchant_name : undefined,
    gasFeeAdvanced: typeof advanced === "boolean" ? advanced : undefined,
  };
  log(actor, "hsp.get_order", `${tag} Order read back: team ${info.merchantName ?? "unavailable"}, gas_fee_advanced ${info.gasFeeAdvanced ?? "unavailable"}`, {
    hsp: hsp.mode,
    flow_id: flowId,
    merchant_name: info.merchantName ?? null,
    gas_fee_advanced: info.gasFeeAdvanced ?? null,
    status: res.status ?? null,
  });
  return info;
}

const gasTreatment = (advanced: boolean | undefined) =>
  advanced === true
    ? "advanced by the platform, not part of the total (gas_fee_advanced: true)"
    : advanced === false
      ? "paid by the payer, included in the total (gas_fee_advanced: false)"
      : "unavailable (the order does not state gas_fee_advanced)";

/** The payer wallet holds less of the payment token than the total to authorize. Nothing was signed. A human funds the wallet */
export class InsufficientBalance extends Error {
  constructor(
    readonly owner: string,
    readonly balanceRaw: bigint,
    readonly totalRaw: bigint,
    symbol: string,
  ) {
    super(
      `The payer wallet ${owner} holds ${formatUsdc(balanceRaw)} ${symbol}, less than the total ${formatUsdc(totalRaw)} ${symbol} (token_total_raw ${totalRaw}). ` +
        `Not signing. A human must fund the wallet; the agent does not.`,
    );
    this.name = "InsufficientBalance";
  }
}

/** Buyer side: prepare -> verify -> approve -> sign -> finalize -> approve -> submit. On quote expiry (30043), starts again from prepare. */
export async function payOrder(hsp: HspClient, p: PayParams): Promise<{ submitted: Json | null; totalRaw: bigint }> {
  const { log, actor } = p;
  const tag = `[HSP ${hsp.mode}]`;
  const config = await hsp.getChainConfig(buildArgs("get_chain_config", hsp.inputSchema("get_chain_config"), {}));
  const { token, network } = selectPayToken(config);
  const protocol = token.payment_protocol;
  // Time passes while waiting for human approval. The order's remaining time is checked again after approval.
  const checkFresh = () => {
    if (p.expiresAt !== undefined && Date.now() > Date.parse(p.expiresAt) - ORDER_MIN_REMAINING_MS) throw new OrderStale(p.flowId, p.expiresAt);
  };

  // The order as HSP holds it. merchant_name is the team's reporting name: a wrong name is attributed to another team.
  const info = await readOrderInfo(hsp, p.flowId, network.name, log, actor);
  if (p.expectedMerchantName && info.merchantName && info.merchantName !== p.expectedMerchantName) {
    throw new Error(`HSP holds this order under team "${info.merchantName}", not "${p.expectedMerchantName}" (flow_id ${p.flowId}). Not signing.`);
  }
  const readBalance = p.tokenBalance ?? (hsp.mode === "live" ? rpcTokenBalance() : undefined);

  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const prep = await hsp.preparePayment(
        buildArgs("prepare_payment", hsp.inputSchema("prepare_payment"), {
          flow_id: p.flowId,
          payer: p.account.address,
          protocol,
        }),
      );
      const totalRaw = BigInt(String(pick("prepare_payment", prep, "token_total_raw")));
      const eip712 = pick<any>("prepare_payment", prep, "eip712");
      const feeRaw = totalRaw - p.amountRaw;
      log(actor, "hsp.prepare_payment", `${tag} Payment prepared: total ${formatUsdc(totalRaw)} ${token.symbol} (order ${formatUsdc(p.amountRaw)} USD, exchange-rate and fee difference ${formatUsdc(feeRaw)})`, {
        hsp: hsp.mode,
        flow_id: p.flowId,
        token_total_raw: totalRaw,
        order_amount_raw: p.amountRaw,
        fee_raw: feeRaw,
        response_keys: Object.keys(prep),
      });

      // The order is a USD amount and the token quantity is set by HSP's exchange rate. Depending on the rate it can be slightly less than the order amount.
      // The risk to the buyer is paying more, so only the upper side is capped.
      if (feeRaw > p.maxFeeRaw) {
        throw new Error(`The payment requires ${formatUsdc(feeRaw)} more than the order amount (fee). This exceeds the allowed limit of ${formatUsdc(p.maxFeeRaw)}. Not signing.`);
      }
      checkTypedData(eip712, { protocol, payer: p.account.address, payTo: p.expectedPayTo, token, totalRaw });

      // HSP guide: before signing, the wallet must hold at least token_total_raw of this exact token contract.
      let balanceLine = "not checked (mock mode: no token moves)";
      if (readBalance) {
        const balance = await readBalance({ token: token.address, chainId: Number(token.chain_id), owner: p.account.address });
        log(actor, "hsp.balance_check", `${tag} Payer balance ${formatUsdc(balance)} ${token.symbol}, total to authorize ${formatUsdc(totalRaw)}`, {
          hsp: hsp.mode,
          flow_id: p.flowId,
          balance_raw: balance,
          token_total_raw: totalRaw,
          token: token.address,
        });
        if (balance < totalRaw) throw new InsufficientBalance(p.account.address, balance, totalRaw, token.symbol);
        balanceLine = `${formatUsdc(balance)} ${token.symbol} (covers the total)`;
      }

      const details = {
        "Team (merchant_name)": info.merchantName ?? p.expectedMerchantName ?? "unavailable",
        "Pay-to address": p.expectedPayTo,
        "Payer address": p.account.address,
        token_total_raw: `${totalRaw} (${formatUsdc(totalRaw)} ${token.symbol}, order ${formatUsdc(p.amountRaw)} USD)`,
        "Token": `${token.symbol} ${token.address} (${network.display_name ?? network.name}, ${protocol})`,
        "Network fee": gasTreatment(info.gasFeeAdvanced),
        "Payer balance": balanceLine,
        flow_id: p.flowId,
        "HSP mode": hsp.mode === "live" ? "live" : "mock",
      };
      if (!(await p.approve("Sign payment", details))) throw new ApprovalDenied("signing");
      checkFresh();

      // The received eip712 data is signed as is, without modification.
      const signature = await p.account.signTypedData(eip712);
      log(actor, "hsp.sign", `${tag} EIP-712 signed (${eip712.primaryType})`, { hsp: hsp.mode, flow_id: p.flowId });

      // The signature and the values from prepare_payment are passed on unchanged (only the fields in the schema).
      const fin = await hsp.finalizePayment(buildArgs("finalize_payment", hsp.inputSchema("finalize_payment"), { ...prep, signature }));
      pick("finalize_payment", fin, "payment_mandate_json");
      log(actor, "hsp.finalize_payment", `${tag} Payment mandate received`, { hsp: hsp.mode, flow_id: p.flowId, response_keys: Object.keys(fin) });

      if (!(await p.approve("Submit payment", details))) throw new ApprovalDenied("submission");
      checkFresh();

      let submitted: Json | null = null;
      try {
        // payment_mandate_json is not modified.
        submitted = await hsp.submitPayment(buildArgs("submit_payment", hsp.inputSchema("submit_payment"), { ...fin }));
      } catch (e) {
        if (e instanceof HspError) throw e;
        // The response is uncertain. No new order is created; the same flow_id is handed on to be queried.
        log(actor, "hsp.submit_payment.uncertain", `${tag} Submission response uncertain: ${(e as Error).message}. Querying the same flow_id`, {
          hsp: hsp.mode,
          flow_id: p.flowId,
        });
        return { submitted: null, totalRaw };
      }
      log(actor, "hsp.submit_payment", `${tag} Payment submitted`, { hsp: hsp.mode, flow_id: p.flowId, response: submitted });
      return { submitted, totalRaw };
    } catch (e) {
      if (e instanceof HspError && e.code === HSP_ERR_QUOTE_EXPIRED && attempt < 3) {
        log(actor, "hsp.quote_expired", `${tag} Quote expired (30043). Starting again from prepare_payment (${attempt}/3)`, {
          hsp: hsp.mode,
          flow_id: p.flowId,
        });
        continue;
      }
      throw e;
    }
  }
  throw new Error("unreachable");
}

/** Approval was late and little time remains before the order expires. Nothing was submitted. A new order is needed */
export class OrderStale extends Error {
  constructor(
    readonly flowId: string,
    readonly expiresAt: string,
  ) {
    super(`The order's expiry (${expiresAt}) is less than ${ORDER_MIN_REMAINING_MS / 60_000} minutes away (flow_id ${flowId}). Nothing was submitted. A new order is needed.`);
    this.name = "OrderStale";
  }
}

export class ApprovalDenied extends Error {
  constructor(step: string) {
    super(`The human did not approve ${step}. Stopping.`);
    this.name = "ApprovalDenied";
  }
}

export class PaymentFailed extends Error {
  constructor(
    readonly flowId: string,
    readonly status: string,
    /** payment.status_reason as HSP returned it, when it returned one */
    readonly reason?: string,
  ) {
    super(`Payment failed: flow_id ${flowId}, status ${status}` + (reason ? ` (${reason})` : ""));
    this.name = "PaymentFailed";
  }
}

/** Not finalized yet. Not a failure. Querying the same flow_id again is enough. */
export class WaitTimeout extends Error {
  constructor(
    readonly flowId: string,
    readonly status: string,
  ) {
    super(`Timed out waiting for payment finality: flow_id ${flowId}, last status ${status}`);
    this.name = "WaitTimeout";
  }
}

export type FinalitySource = "hsp" | "hsp-gateway" | "onchain" | "hsp-gateway+onchain";

export interface FinalizedPayment {
  status: string;
  /**
   * The HSP response that confirmed finality. Either the query_payment response or, on the fallback (gateway),
   * the last good query_payment response with the gateway payment record put into it.
   */
  response: Json;
  ref: PaymentRef;
  elapsedMs: number;
  /**
   * What finality was confirmed by.
   * hsp: payment-finalized from MCP query_payment (default)
   * hsp-gateway: payment-finalized from the HSP gateway's payment status API (fallback)
   * onchain: checked directly on the payment chain (fallback)
   */
  finalitySource: FinalitySource;
  /** On the fallback: the last status query_payment gave and the error after it */
  mcp?: { lastStatus: string; error: string };
  /** On the fallback (onchain): what was confirmed on chain */
  onchain?: { txHash: string; blockNumber: bigint; finalizedBlock: bigint; transferredRaw: bigint };
}

/** HSP's MCP query tool returns an error after block inclusion. That tool cannot tell whether the payment is finalized. */
export class HspQueryUnavailable extends Error {
  constructor(
    readonly flowId: string,
    readonly lastStatus: string,
    readonly txHash: string | undefined,
    readonly hspError: string,
  ) {
    super(
      `HSP query_payment returns a lookup error after ${lastStatus} (${hspError}). flow_id ${flowId}` +
        (txHash ? `, transaction ${txHash}` : "") +
        `. payment-finalized could not be confirmed, so nothing is written to the ledger. ` +
        `To confirm finality from the HSP gateway's payment status or on chain, run with HSP_FINALITY_FALLBACK=gateway,onchain (see README).`,
    );
    this.name = "HspQueryUnavailable";
  }
}

/** What was confirmed differs from the order. Querying again does not change it */
export class SettlementMismatch extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SettlementMismatch";
  }
}

/** Stops when this many queries fail in a row (5 minutes at the live 15 s interval) */
const MAX_CONSECUTIVE_ERRORS = 20;

/** Finds the payment transaction hash in a response */
export function paymentTxOf(response: Json | undefined): string | undefined {
  if (!response) return undefined;
  const pay = ((response.payment as Json | undefined) ?? {}) as Json;
  return [pay.tx_signature, pay.tx_hash, pay.transaction_hash, response.tx_hash].find((v) => typeof v === "string" && v.length > 0) as
    | string
    | undefined;
}

/**
 * Errors query_payment returns at the order lookup step. They are separate from the status of the payment itself (two seen on the real server):
 *  - "gateway code 30001: payment invalid": after the payment is finalized
 *  - "gateway code 10003: payment timeout": after the order expiry (cart_expiry) has passed.
 *    A payment submitted just before the expiry still proceeds on chain, and the gateway payment record keeps being updated
 */
const isOrderLookupError = (e: unknown): e is HspError =>
  e instanceof HspError && (e.code === 30001 || /payment (invalid|timeout)/i.test(e.message));
const ON_CHAIN_STATUSES = ["payment-included", "payment-safe"];
/** HSP guide: after this long without payment-safe, payment-finalized or payment-failed, "Pending confirmation" is reported and querying continues */
export const PENDING_AFTER_MS = 10 * 60_000;

/** What was seen while waiting for finality. A wait split across several calls resumes from it */
export interface WaitState {
  /** Last status query_payment gave */
  last: string;
  /** Last good query_payment response */
  lastGood?: Json;
  lastGateway?: string;
  fallbackAnnounced?: boolean;
  /** Number of queries that failed in a row */
  consecutiveErrors?: number;
  /** When the wait for this payment began (first call) */
  startedAt?: number;
  /** "Pending confirmation" has been reported once */
  pendingAnnounced?: boolean;
  /** The payment-timeout status has been reported once */
  timeoutAnnounced?: boolean;
  /** Statuses outside the HSP guide that have been reported */
  unrecognized?: string[];
}

/** Reads the HSP gateway payment record by flow_id (the payment status API the HSP payment page uses) */
export type GatewayPaymentFetcher = (flowId: string) => Promise<Json>;

/**
 * Builds a function that calls the payment status API at the origin of the payment_url returned by create_order.
 * GET {origin}/api/v1/payment/flow/{flow_id} -> { code, msg, data }
 */
export function gatewayPaymentFetcher(paymentUrl: string): GatewayPaymentFetcher {
  const origin = new URL(paymentUrl).origin;
  return async (flowId) => {
    const url = `${origin}/api/v1/payment/flow/${encodeURIComponent(flowId)}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
    const body = (await res.json()) as { code?: number; msg?: string; data?: Json };
    if (!res.ok || body.code !== 0 || !body.data) {
      throw new HspError(`HSP gateway payment status lookup failed (${url}): HTTP ${res.status}, code ${body.code}, ${body.msg}`, "gateway.payment_flow", body.code, body);
    }
    return body.data;
  };
}

/**
 * Fallback. Used only when HSP query_payment returns an order lookup error (30001 payment invalid, payment timeout).
 * Every item given must pass for the payment to count as finalized.
 */
export interface FinalityFallback {
  /** Confirms payment-finalized from the HSP gateway's payment status API */
  gateway?: GatewayPaymentFetcher;
  /** Checks the transaction's success, transfer and finality directly on the payment chain */
  chain?: { verifier: ChainVerifier; token: string; payer: string; payTo: string; minRaw: bigint };
}

/**
 * Polls query_payment periodically (every 15 s when live). Returns only on payment-finalized.
 *
 * Statuses follow the HSP Agentic Payment guide's table:
 *  - payment-submitted, payment-verified, payment-processing, payment-included: keep querying the same payment.
 *  - payment-timeout: the payment remains recoverable. Keep querying the same payment; no new order is created.
 *  - payment-safe: on chain with half of the confirmations. Not finality. The guide's reporting agent stops here;
 *    this code keeps querying, because the ledger is written only at payment-finalized.
 *  - payment-finalized: final.
 *  - payment-failed: stop and report payment.status_reason.
 *  - anything else: shown as returned. Neither success nor failure is inferred from the name.
 */
export async function waitFinalized(
  hsp: HspClient,
  p: {
    flowId: string;
    merchantName: string;
    log: LogFn;
    actor: string;
    intervalMs?: number;
    timeoutMs?: number;
    fallback?: FinalityFallback;
    /** This order's payment_request_id. Used to check that the gateway record belongs to this order */
    paymentRequestId?: string;
    /** When the wait is split across several calls, resumes from the state seen in the earlier call (pass the same object again) */
    state?: WaitState;
    /** After this long without payment-safe, payment-finalized or payment-failed, "Pending confirmation" is reported once (default 10 minutes) */
    pendingAfterMs?: number;
  },
): Promise<FinalizedPayment> {
  const interval = p.intervalMs ?? (hsp.mode === "live" ? 15_000 : Number(process.env.MOCK_HSP_POLL_MS ?? 150));
  const timeout = p.timeoutMs ?? (hsp.mode === "live" ? 20 * 60_000 : 60_000);
  const pendingAfter = p.pendingAfterMs ?? PENDING_AFTER_MS;
  const start = Date.now();
  const tag = `[HSP ${hsp.mode}]`;
  const fb = p.fallback && (p.fallback.gateway || p.fallback.chain) ? p.fallback : undefined;
  const st = p.state ?? { last: "" };
  st.startedAt ??= start;

  /** Applies the guide's status table to a status that is not final. Only payment-failed throws. */
  const onStatus = (status: string, source: "query_payment" | "gateway", reason: unknown) => {
    if (status === FAILED_STATUS) throw new PaymentFailed(p.flowId, status, typeof reason === "string" && reason ? reason : undefined);
    if (status === TIMEOUT_STATUS && !st.timeoutAnnounced) {
      st.timeoutAnnounced = true;
      p.log(p.actor, "hsp.payment_timeout", `${tag} HSP reports ${TIMEOUT_STATUS} (${source}). The payment remains recoverable: the same payment keeps being queried and no new order is created`, {
        hsp: hsp.mode,
        flow_id: p.flowId,
        payment_request_id: p.paymentRequestId ?? null,
        source,
      });
    }
    if (!KNOWN_STATUSES.has(status) && !st.unrecognized?.includes(status)) {
      (st.unrecognized ??= []).push(status);
      p.log(p.actor, "hsp.unrecognized_status", `${tag} Status "${status}" (${source}) is not in the HSP guide. It is shown as returned; neither success nor failure is assumed. Querying continues`, {
        hsp: hsp.mode,
        flow_id: p.flowId,
        payment_request_id: p.paymentRequestId ?? null,
        source,
        unrecognized_status: status,
      });
    }
  };

  /** HSP guide: 10 minutes without payment-safe, payment-finalized or payment-failed -> report "Pending confirmation" with both identifiers and keep querying */
  const reportPending = () => {
    const reachedSafe = st.last === "payment-safe" || st.lastGateway === "payment-safe";
    if (st.pendingAnnounced || reachedSafe || Date.now() - st.startedAt! <= pendingAfter) return;
    st.pendingAnnounced = true;
    const reqId = p.paymentRequestId ?? (st.lastGood?.payment_request_id as string | undefined);
    p.log(
      p.actor,
      "hsp.pending_confirmation",
      `${tag} Pending confirmation: ${Math.round(pendingAfter / 60_000)} minutes without payment-safe, payment-finalized or payment-failed. ` +
        `flow_id ${p.flowId}, payment_request_id ${reqId ?? "unavailable"}. The same payment keeps being queried; no new order is created`,
      { hsp: hsp.mode, flow_id: p.flowId, payment_request_id: reqId ?? null, last_status: st.last || st.lastGateway || null },
    );
  };

  for (;;) {
    try {
      const polled = await pollOnce();
      st.consecutiveErrors = 0;
      if (isFinalized(polled)) return polled;
    } catch (e) {
      // Definitively bad outcomes are rethrown right away
      if (e instanceof PaymentFailed || e instanceof HspQueryUnavailable || e instanceof SettlementMismatch) throw e;
      if (isOrderLookupError(e)) throw e; // order lookup error that cannot be confirmed through the fallback (30001, payment timeout)
      // Other errors (network, transient server errors) may be momentary. Polling continues, but stops if they pile up in a row.
      st.consecutiveErrors = (st.consecutiveErrors ?? 0) + 1;
      if (st.consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) throw e;
      if (st.consecutiveErrors === 1) {
        p.log(p.actor, "hsp.poll_error", `${tag} Error while polling: ${(e as Error).message.split("\n")[0]}. Polling continues`, {
          hsp: hsp.mode,
          flow_id: p.flowId,
          error: (e as Error).message,
        });
      }
    }
    reportPending();
    if (Date.now() - start > timeout) throw new WaitTimeout(p.flowId, st.last || st.lastGateway || "checking");
    await new Promise((r) => setTimeout(r, interval));
  }

  function isFinalized(x: Json | FinalizedPayment): x is FinalizedPayment {
    return (x as FinalizedPayment).finalitySource !== undefined;
  }

  /** Polls once. Returns a FinalizedPayment if finality was confirmed, an empty object if not yet */
  async function pollOnce(): Promise<Json | FinalizedPayment> {
    let res: Json | undefined;
    try {
      res = await hsp.queryPayment(
        buildArgs("query_payment", hsp.inputSchema("query_payment"), {
          flow_id: p.flowId,
          expected_merchant_name: p.merchantName,
        }),
      );
    } catch (e) {
      // Only order lookup errors (30001 payment invalid, payment timeout) are handled separately. Other errors are rethrown as is.
      if (!isOrderLookupError(e)) throw e;
      const knownTx = paymentTxOf(st.lastGood);
      const sawOnChain = ON_CHAIN_STATUSES.includes(st.last);
      // Without a fallback: an error after block inclusion is explained plainly and the wait stops
      if (!fb) throw sawOnChain ? new HspQueryUnavailable(p.flowId, st.last, knownTx, e.message) : e;
      // Confirming by chain alone requires the transaction hash HSP reported
      if (!fb.gateway && !(sawOnChain && knownTx)) throw sawOnChain ? new HspQueryUnavailable(p.flowId, st.last, knownTx, e.message) : e;

      if (!st.fallbackAnnounced) {
        const how = [fb.gateway && "the HSP gateway's payment status", fb.chain && "the payment chain"].filter(Boolean).join(" and ");
        p.log(p.actor, "hsp.query_payment.error", `${tag} query_payment lookup error (${e.message}). Last status seen: ${st.last || "none"}. Confirming finality from ${how}`, {
          hsp: hsp.mode,
          flow_id: p.flowId,
          last_status: st.last || null,
          hsp_error: e.message,
          tx: knownTx ?? null,
        });
        st.fallbackAnnounced = true;
      }

      // 1) HSP gateway payment record
      let txHash = knownTx;
      let gatewayRecord: Json | undefined;
      if (fb.gateway) {
        const rec = await fb.gateway(p.flowId);
        const status = String(pick("gateway.payment_flow", rec, "status"));
        if (status !== st.lastGateway) {
          p.log(p.actor, "hsp.gateway_status", `${tag} Gateway payment status ${status}` + (rec.status_reason ? ` (${String(rec.status_reason)})` : ""), {
            hsp: hsp.mode,
            flow_id: p.flowId,
            status,
            response: rec,
          });
          st.lastGateway = status;
        }
        // Checks that the record belongs to this order
        const wantReq = p.paymentRequestId ?? (st.lastGood?.payment_request_id as string | undefined);
        if (wantReq && rec.payment_request_id && rec.payment_request_id !== wantReq) {
          throw new SettlementMismatch(`The gateway's payment_request_id (${String(rec.payment_request_id)}) differs from the order's (${wantReq}).`);
        }
        if (status !== FINAL_STATUS) onStatus(status, "gateway", rec.status_reason);
        if (status === FINAL_STATUS) {
          if (typeof rec.tx_signature !== "string" || !rec.tx_signature) throw new SettlementMismatch("The gateway's finalized record has no transaction hash.");
          if (knownTx && !sameAddr(rec.tx_signature, knownTx)) {
            throw new SettlementMismatch(`The gateway's transaction hash (${rec.tx_signature}) differs from the one query_payment reported (${knownTx}).`);
          }
          gatewayRecord = rec;
          txHash = rec.tx_signature;
        }
      }

      // 2) Payment chain
      let chain: FinalizedPayment["onchain"];
      if (fb.chain && txHash && (!fb.gateway || gatewayRecord)) {
        const c = await fb.chain.verifier.check({ txHash, token: fb.chain.token, from: fb.chain.payer, to: fb.chain.payTo });
        if (!c.success) throw new PaymentFailed(p.flowId, "transaction failed on chain");
        if (c.transferredRaw < fb.chain.minRaw) {
          throw new SettlementMismatch(`Chain check failed: the amount transferred in transaction ${txHash} (${c.transferredRaw}) is less than the required amount (${fb.chain.minRaw}).`);
        }
        if (c.finalized) {
          chain = { txHash, blockNumber: c.blockNumber, finalizedBlock: c.finalizedBlock, transferredRaw: c.transferredRaw };
          p.log(p.actor, "chain.finalized", `Finality confirmed on chain: transaction block ${c.blockNumber} ≤ finalized block ${c.finalizedBlock}, transfer of ${formatUsdc(c.transferredRaw)} confirmed`, {
            hsp: hsp.mode,
            flow_id: p.flowId,
            tx: txHash,
            block: c.blockNumber,
            finalized_block: c.finalizedBlock,
            transferred_raw: c.transferredRaw,
          });
        }
      }

      const gatewayOk = !fb.gateway || gatewayRecord !== undefined;
      const chainOk = !fb.chain || chain !== undefined;
      if (gatewayOk && chainOk) {
        const finalitySource: FinalitySource = fb.gateway && fb.chain ? "hsp-gateway+onchain" : fb.gateway ? "hsp-gateway" : "onchain";
        const base: Json = st.lastGood ?? { flow_id: p.flowId, payment_request_id: p.paymentRequestId };
        return {
          status: FINAL_STATUS,
          // If there is a gateway record, it is HSP's latest payment record. Otherwise the last good query_payment response is left as is.
          response: gatewayRecord ? { ...base, status: gatewayRecord.status, payment: gatewayRecord } : base,
          ref: paymentRefOf(hsp.mode, p.flowId),
          elapsedMs: Date.now() - start,
          finalitySource,
          mcp: { lastStatus: st.last || "not queried", error: e.message },
          onchain: chain,
        };
      }
    }

    if (res) {
      const status = String(pick("query_payment", res, "status"));
      st.lastGood = res;
      if (status !== st.last) {
        p.log(p.actor, "hsp.query_payment", `${tag} Payment status ${status}`, {
          hsp: hsp.mode,
          flow_id: p.flowId,
          status,
          // The real response is kept as is (transaction hash, etc.)
          response: res,
        });
        st.last = status;
      }
      if (status === FINAL_STATUS) {
        return { status, response: res, ref: paymentRefOf(hsp.mode, p.flowId), elapsedMs: Date.now() - start, finalitySource: "hsp" };
      }
      onStatus(status, "query_payment", ((res.payment as Json | undefined) ?? {}).status_reason ?? res.status_reason);
    }
    return {};
  }
}

/** Exchange-rate difference the seller tolerates: the token amount received may be below the order's USD amount by up to this ratio (2%) */
export const SELLER_SHORTFALL_BPS = 200n;

/**
 * Seller side: checks from the query_payment response that the finalized payment belongs to this order.
 * Only values present in the response are checked. On a difference it throws so that nothing is written to the ledger.
 */
export function verifySettlement(
  response: Json,
  want: { order: Order; payer: string },
): { paidRaw?: bigint; payer?: string; txHash?: string; attributionVerified?: boolean } {
  const { order } = want;
  const pay = ((response.payment as Json | undefined) ?? {}) as Json;
  const fail = (why: string) => {
    throw new Error(`Payment check failed (flow_id ${order.flowId}): ${why}. Not writing to the ledger.`);
  };
  // false stops the record. When query_payment never answered for this payment (it returns a lookup error once the
  // order is finalized or expired), the field is absent: attribution is then reported as unavailable, never as verified.
  if (response.attribution_verified === false) fail("HSP could not verify the merchant name (attribution_verified: false)");
  const attributionVerified = typeof response.attribution_verified === "boolean" ? response.attribution_verified : undefined;

  const paidTo = pay.to_pay_address ?? response.pay_to;
  if (typeof paidTo === "string" && !sameAddr(paidTo, order.payTo)) fail(`pay-to address ${paidTo}`);
  const payer = pay.payer_address ?? response.payer;
  if (typeof payer === "string" && !sameAddr(payer, want.payer)) fail(`payer address ${payer} (expected ${want.payer})`);
  const tokenAddr = pay.token_address;
  if (typeof tokenAddr === "string" && !sameAddr(tokenAddr, order.token)) fail(`token ${tokenAddr}`);
  const reqId = pay.payment_request_id ?? response.payment_request_id;
  if (typeof reqId === "string" && reqId !== order.paymentRequestId) fail(`payment_request_id ${reqId}`);

  const usd = pay.usd_amount;
  if (typeof usd === "string" && parseUnits(usd, 6) !== order.amountRaw) fail(`USD amount ${usd} (order ${formatUsdc(order.amountRaw)})`);

  let paidRaw: bigint | undefined;
  if (response.token_total_raw !== undefined && response.token_total_raw !== null) paidRaw = BigInt(String(response.token_total_raw));
  else if (typeof pay.pay_amount === "string") paidRaw = parseUnits(pay.pay_amount, 6);
  if (paidRaw !== undefined) {
    const floor = order.amountRaw - (order.amountRaw * SELLER_SHORTFALL_BPS) / 10_000n;
    if (paidRaw < floor) fail(`amount received ${formatUsdc(paidRaw)} is more than 2% below the order ${formatUsdc(order.amountRaw)}`);
  }

  return { paidRaw, payer: typeof payer === "string" ? payer : undefined, txHash: paymentTxOf(response), attributionVerified };
}

/**
 * The result report from the HSP Agentic Payment guide, built only from values that were actually returned or retained.
 * A value that was not returned is reported as "unavailable". Status and team attribution are reported separately.
 */
export function resultReport(r: {
  /** The status as HSP returned it, with its source when it did not come from query_payment */
  status: string;
  merchantName: string;
  /** The HSP response the status came from (query_payment, or the last good one with the gateway record put into it) */
  response: Json;
  /** token_total_raw from prepare_payment, when the caller retained it */
  tokenTotalRaw?: bigint;
}): Record<string, string> {
  const pay = ((r.response.payment as Json | undefined) ?? {}) as Json;
  const text = (...vs: unknown[]) => {
    const v = vs.find((x) => (typeof x === "string" && x.length > 0) || typeof x === "number" || typeof x === "bigint" || typeof x === "boolean");
    return v === undefined ? "unavailable" : String(v);
  };
  return {
    "Payment status": r.status,
    "Hackathon team": r.merchantName,
    "Team attribution verified": text(r.response.attribution_verified),
    Network: text(pay.network, r.response.network),
    "Raw authorization amount (raw units)": text(r.tokenTotalRaw, r.response.token_total_raw),
    "Recipient address": text(pay.to_pay_address, r.response.pay_to),
    "Payer address": text(pay.payer_address, r.response.payer),
    "Transaction hash": text(paymentTxOf(r.response)),
  };
}

export const RESULT_REPORT_TITLE = "HSP Agentic Payment — QA Result";

export function formatResultReport(report: Record<string, string>): string {
  return [RESULT_REPORT_TITLE, ...Object.entries(report).map(([k, v]) => `${k}: ${v}`)].join("\n");
}
