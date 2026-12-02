/**
 * Interface that wraps the 8 HSP (HashKey Settlement Platform) MCP tools as they are.
 * live and mock implement the same interface.
 *
 * Arguments are never guessed. Each tool's input schema is queried first (inputSchema),
 * and buildArgs() picks only the fields in that schema. If a required field is empty, it fails before the call.
 */

export type Json = Record<string, unknown>;

export const HSP_TOOLS = [
  "get_chain_config",
  "create_order",
  "get_order",
  "estimate_fee",
  "prepare_payment",
  "finalize_payment",
  "submit_payment",
  "query_payment",
] as const;

export type HspTool = (typeof HSP_TOOLS)[number];

export interface ToolSchema {
  type?: string;
  properties?: Record<string, unknown>;
  required?: string[];
  additionalProperties?: unknown;
}

export interface HspClient {
  /** Whether this is a live run or a mock run. Logs, the UI and the README mark which one it is. */
  readonly mode: "live" | "mock";
  /** Input schema of the tool, queried after connecting */
  inputSchema(tool: HspTool): ToolSchema;
  call(tool: HspTool, args: Json): Promise<Json>;

  getChainConfig(args?: Json): Promise<Json>;
  createOrder(args: Json): Promise<Json>;
  getOrder(args: Json): Promise<Json>;
  estimateFee(args: Json): Promise<Json>;
  preparePayment(args: Json): Promise<Json>;
  finalizePayment(args: Json): Promise<Json>;
  submitPayment(args: Json): Promise<Json>;
  queryPayment(args: Json): Promise<Json>;

  close(): Promise<void>;
}

export class HspError extends Error {
  constructor(
    message: string,
    readonly tool: string,
    /** HSP error code (e.g. 30043 = quote expired). undefined when unknown */
    readonly code?: number,
    readonly detail?: unknown,
  ) {
    super(message);
    this.name = "HspError";
  }
}

/** Quote expired. Start again from prepare_payment. */
export const HSP_ERR_QUOTE_EXPIRED = 30043;

/** Shared skeleton that implements the 8 tool methods with a single call() */
export abstract class BaseHspClient implements HspClient {
  abstract readonly mode: "live" | "mock";
  abstract inputSchema(tool: HspTool): ToolSchema;
  abstract call(tool: HspTool, args: Json): Promise<Json>;
  abstract close(): Promise<void>;

  getChainConfig(args: Json = {}) {
    return this.call("get_chain_config", args);
  }
  createOrder(args: Json) {
    return this.call("create_order", args);
  }
  getOrder(args: Json) {
    return this.call("get_order", args);
  }
  estimateFee(args: Json) {
    return this.call("estimate_fee", args);
  }
  preparePayment(args: Json) {
    return this.call("prepare_payment", args);
  }
  finalizePayment(args: Json) {
    return this.call("finalize_payment", args);
  }
  submitPayment(args: Json) {
    return this.call("submit_payment", args);
  }
  queryPayment(args: Json) {
    return this.call("query_payment", args);
  }
}

/**
 * Builds the arguments by picking from the candidate values only the fields in the schema.
 * If there is no value for a required field, it fails and shows the schema (nothing is filled in by guessing).
 */
export function buildArgs(tool: HspTool, schema: ToolSchema, candidates: Json): Json {
  const props = Object.keys(schema.properties ?? {});
  const args: Json = {};
  for (const key of props) {
    const v = candidates[key];
    if (v !== undefined && v !== null) args[key] = v;
  }
  const missing = (schema.required ?? []).filter((k) => !(k in args));
  if (missing.length > 0) {
    throw new HspError(
      `${tool}: required arguments without a value: ${missing.join(", ")}. Schema: ${JSON.stringify(schema)}`,
      tool,
      undefined,
      { missing, schema, have: Object.keys(candidates) },
    );
  }
  return args;
}

/** Takes a field out of the response. If it is missing, fails and shows the whole response. */
export function pick<T = unknown>(tool: string, res: Json, key: string): T {
  const v = res[key];
  if (v === undefined || v === null) {
    throw new HspError(`${tool}: the response has no ${key}. Response: ${JSON.stringify(res)}`, tool, undefined, res);
  }
  return v as T;
}

/**
 * Payment statuses, in the order the HSP Agentic Payment guide (revision 2026-10-30) lists them.
 * Only payment-finalized counts as finalized. payment-safe does not.
 */
export const PAYMENT_STATUS_ORDER = [
  "payment-submitted",
  "payment-verified",
  "payment-processing",
  "payment-included",
  "payment-safe",
  "payment-finalized",
] as const;
export const FINAL_STATUS = "payment-finalized";
/** The only failed status in the HSP guide. No other status is treated as a failure. */
export const FAILED_STATUS = "payment-failed";
/** Per the HSP guide the payment remains recoverable: the same payment keeps being queried and no new order is created. */
export const TIMEOUT_STATUS = "payment-timeout";
/** Statuses of an order that has not been paid yet (payment-required on the real server, order-created in the mock) */
const UNPAID_STATUSES = ["payment-required", "order-created"];
/** Every status this code knows. Any other status is shown as returned; neither success nor failure is inferred from its name. */
export const KNOWN_STATUSES: ReadonlySet<string> = new Set([...PAYMENT_STATUS_ORDER, FAILED_STATUS, TIMEOUT_STATUS, ...UNPAID_STATUSES]);

// ---------------------------------------------------------------- payment token (get_chain_config)

export interface ChainToken {
  address: string;
  chain_id: number;
  decimals: number;
  symbol: string;
  name?: string;
  /** eip3009 or permit2 */
  payment_protocol: string;
  permit2_spender?: string;
  version?: string;
}

export interface ChainNetwork {
  chain_id: number;
  name: string;
  display_name?: string;
  is_testnet?: boolean;
}

export interface PayToken {
  token: ChainToken;
  network: ChainNetwork;
}

/** Test token for payments from the organizers' guide: Circle test USDC on Ethereum Sepolia */
export const DEFAULT_PAY_CHAIN_ID = 11155111;
export const DEFAULT_PAY_TOKEN = "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238";

/**
 * Picks the token to pay with from the get_chain_config response.
 * The network, token address, decimals and payment protocol are taken from this response. Fails if the token is not in the response.
 */
export function selectPayToken(
  config: Json,
  want: { chainId?: number; address?: string } = {},
): PayToken {
  const chainId = want.chainId ?? Number(process.env.HSP_PAY_CHAIN_ID || DEFAULT_PAY_CHAIN_ID);
  const address = (want.address ?? (process.env.HSP_PAY_TOKEN || DEFAULT_PAY_TOKEN)).toLowerCase();
  const tokens = (config.tokens as ChainToken[] | undefined) ?? [];
  const networks = (config.networks as ChainNetwork[] | undefined) ?? [];
  const token = tokens.find((t) => Number(t.chain_id) === chainId && String(t.address).toLowerCase() === address);
  const network = networks.find((n) => Number(n.chain_id) === chainId);
  if (!token || !network) {
    const enabled = tokens.map((t) => `${t.symbol}@${t.chain_id}(${t.address})`).join(", ");
    throw new HspError(
      `The payment token is not in get_chain_config: chain ${chainId}, ${address}. Available tokens: ${enabled || "none"}`,
      "get_chain_config",
      undefined,
      config,
    );
  }
  if (!token.payment_protocol) {
    throw new HspError(`The response has no payment_protocol for token ${token.symbol}.`, "get_chain_config", undefined, token);
  }
  return { token, network };
}
