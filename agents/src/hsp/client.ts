/**
 * HSP(HashKey Settlement Platform) MCP 도구 8개를 그대로 감싸는 인터페이스.
 * live와 mock이 같은 인터페이스를 구현한다.
 *
 * 인자를 추측하지 않는다. 각 도구의 입력 스키마를 먼저 조회하고(inputSchema),
 * buildArgs()가 그 스키마에 있는 필드만 골라 넣는다. 필수 필드가 비면 호출 전에 실패한다.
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
  /** 실제 실행인지 모의 실행인지. 로그, 화면, README에서 구분해 표시한다. */
  readonly mode: "live" | "mock";
  /** 접속 후 조회한 도구의 입력 스키마 */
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
    /** HSP 오류 코드 (예: 30043 = 견적 만료). 알 수 없으면 undefined */
    readonly code?: number,
    readonly detail?: unknown,
  ) {
    super(message);
    this.name = "HspError";
  }
}

/** 견적 만료. prepare_payment부터 다시 한다. */
export const HSP_ERR_QUOTE_EXPIRED = 30043;

/** 8개 도구 메서드를 call() 하나로 구현하는 공통 뼈대 */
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
 * 스키마에 있는 필드만 후보 값에서 골라 인자를 만든다.
 * 필수 필드에 넣을 값이 없으면 스키마를 보여주며 실패한다 (추측해서 채우지 않는다).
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
      `${tool}: 필수 인자 ${missing.join(", ")}에 넣을 값이 없습니다. 스키마: ${JSON.stringify(schema)}`,
      tool,
      undefined,
      { missing, schema, have: Object.keys(candidates) },
    );
  }
  return args;
}

/** 응답에서 필드를 꺼낸다. 없으면 응답 전체를 보여주며 실패한다. */
export function pick<T = unknown>(tool: string, res: Json, key: string): T {
  const v = res[key];
  if (v === undefined || v === null) {
    throw new HspError(`${tool}: 응답에 ${key}가 없습니다. 응답: ${JSON.stringify(res)}`, tool, undefined, res);
  }
  return v as T;
}

/** 결제 상태. payment-finalized만 확정이다. payment-safe는 확정이 아니다. */
export const PAYMENT_STATUS_ORDER = [
  "payment-submitted",
  "payment-verified",
  "payment-included",
  "payment-safe",
  "payment-finalized",
] as const;
export const FINAL_STATUS = "payment-finalized";

// ---------------------------------------------------------------- 결제 토큰 (get_chain_config)

export interface ChainToken {
  address: string;
  chain_id: number;
  decimals: number;
  symbol: string;
  name?: string;
  /** eip3009 또는 permit2 */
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

/** 주최 측 안내의 결제용 테스트 토큰: Ethereum Sepolia의 Circle 테스트 USDC */
export const DEFAULT_PAY_CHAIN_ID = 11155111;
export const DEFAULT_PAY_TOKEN = "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238";

/**
 * get_chain_config 응답에서 결제에 쓸 토큰을 고른다.
 * 네트워크, 토큰 주소, 소수 자릿수, 결제 방식은 이 응답의 값을 쓴다. 응답에 없는 토큰이면 실패한다.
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
      `get_chain_config에 결제 토큰이 없습니다: chain ${chainId}, ${address}. 사용 가능한 토큰: ${enabled || "없음"}`,
      "get_chain_config",
      undefined,
      config,
    );
  }
  if (!token.payment_protocol) {
    throw new HspError(`토큰 ${token.symbol}의 payment_protocol이 응답에 없습니다.`, "get_chain_config", undefined, token);
  }
  return { token, network };
}
