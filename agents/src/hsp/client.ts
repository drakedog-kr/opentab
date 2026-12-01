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
