/**
 * HSP 결제 절차 (브리프 8절). 인자 형식은 실제 HSP MCP 서버의 입력 스키마를 따른다.
 *
 * 판매 측: createOrder -> (구매 측 결제) -> waitFinalized -> 장부 기록
 * 구매 측: payOrder = prepare -> [검증] -> [승인] -> 서명 -> finalize -> [승인] -> submit
 *
 * 인자는 buildArgs()가 조회한 스키마에 맞춰 만든다. 응답은 고치지 않고 다음 단계에 넘긴다.
 */
import { randomBytes } from "node:crypto";
import { keccak256, parseUnits, toHex, type Hex, type LocalAccount } from "viem";
import type { ApproveFn } from "../approve.js";
import type { LogFn } from "../log.js";
import type { ChainVerifier } from "./chainFinality.js";
import { formatUsdc } from "../policy.js";
import {
  FINAL_STATUS,
  HSP_ERR_QUOTE_EXPIRED,
  HspError,
  buildArgs,
  pick,
  selectPayToken,
  type ChainToken,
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
  /** 결제 네트워크와 토큰 (get_chain_config 기준) */
  network: string;
  chainId: number;
  token: string;
  tokenSymbol: string;
  protocol: string;
  /** create_order가 돌려준 결제 페이지 주소 (HSP 게이트웨이의 위치) */
  paymentUrl?: string;
  /** 주문의 유효 기한 (cart_expiry). 지나면 HSP가 이 주문을 "payment timeout"으로 다룬다 */
  expiresAt?: string;
}

const X402 = "https://www.x402.org/";
const CART_TTL_MS = 2 * 60 * 60 * 1000;
/**
 * 제출 시점에 주문의 유효 기한이 이만큼은 남아 있어야 한다 (확정까지 20분쯤 걸린다).
 * 기한이 지나면 결제가 체인에서 진행 중이어도 HSP의 주문 조회가 오류를 낸다.
 */
export const ORDER_MIN_REMAINING_MS = 30 * 60 * 1000;

/** 6자리 정수를 USD 문자열로. 센트 단위면 "2.00", 그보다 잘면 필요한 자릿수까지 */
export function usdString(raw: bigint): string {
  if (raw % 10_000n === 0n) {
    const cents = raw / 10_000n;
    return `${cents / 100n}.${(cents % 100n).toString().padStart(2, "0")}`;
  }
  return formatUsdc(raw);
}

const sameAddr = (a: unknown, b: unknown) => String(a).toLowerCase() === String(b).toLowerCase();

/** 판매 측: 네트워크와 토큰을 확인하고 주문(CartMandate)을 만든다. */
export async function createOrder(
  hsp: HspClient,
  p: { merchantName: string; payTo: string; amountRaw: bigint; description?: string },
  log: LogFn,
  actor: string,
): Promise<Order> {
  const config = await hsp.getChainConfig(buildArgs("get_chain_config", hsp.inputSchema("get_chain_config"), {}));
  const { token, network } = selectPayToken(config);
  if (Number(token.decimals) !== 6) {
    throw new HspError(`결제 토큰의 소수 자릿수가 6이 아닙니다 (${token.decimals}). 장부는 6자리 USD 단위를 씁니다.`, "get_chain_config");
  }
  log(actor, "hsp.get_chain_config", `[HSP ${hsp.mode}] 결제 수단 확인: ${network.display_name ?? network.name}의 ${token.symbol} (${token.payment_protocol})`, {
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
  // merchant_authorization은 넣지 않는다. 서버가 merchant_name을 덮어쓰고 서명한다.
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
          display_items: [{ label: p.description ?? "주문", amount }],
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
    // details.id가 payment_request_id가 된다 (도구 설명). 응답에 있으면 그 값을 쓴다.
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
  log(actor, "hsp.create_order", `[HSP ${hsp.mode}] 주문 생성 ${usd} USD, flow_id ${order.flowId}`, {
    hsp: hsp.mode,
    flow_id: order.flowId,
    payment_request_id: order.paymentRequestId,
    args,
    response: res,
  });
  return order;
}

/**
 * 서명하기 전에, 서명할 EIP-712 데이터가 우리가 아는 값과 같은지 확인한다.
 * 수취 주소, 지불 주소, 금액, 토큰 컨트랙트, 체인이 하나라도 다르면 서명하지 않는다.
 */
export function checkTypedData(
  eip712: any,
  want: { protocol: string; payer: string; payTo: string; token: ChainToken; totalRaw: bigint },
): void {
  const fail = (why: string) => {
    throw new TypedDataMismatch(`서명할 데이터가 예상과 다릅니다: ${why}. 서명하지 않습니다.`);
  };
  const { domain, message, primaryType } = eip712 ?? {};
  if (!domain || !message || !primaryType) fail("domain, message, primaryType 중 빠진 것이 있음");
  if (Number(domain.chainId) !== Number(want.token.chain_id)) fail(`chainId ${domain.chainId} (기대 ${want.token.chain_id})`);

  if (want.protocol === "eip3009") {
    if (!/^(Transfer|Receive)WithAuthorization$/.test(primaryType)) fail(`primaryType ${primaryType}`);
    if (!sameAddr(domain.verifyingContract, want.token.address)) fail(`토큰 컨트랙트 ${domain.verifyingContract}`);
    if (!sameAddr(message.from, want.payer)) fail(`지불 주소 ${message.from}`);
    if (!sameAddr(message.to, want.payTo)) fail(`수취 주소 ${message.to} (기대 ${want.payTo})`);
    if (BigInt(message.value) !== want.totalRaw) fail(`금액 ${message.value} (token_total_raw ${want.totalRaw})`);
    return;
  }
  if (want.protocol === "permit2") {
    if (!/^Permit(Witness)?TransferFrom$/.test(primaryType)) fail(`primaryType ${primaryType}`);
    if (!sameAddr(message.permitted?.token, want.token.address)) fail(`토큰 컨트랙트 ${message.permitted?.token}`);
    if (BigInt(message.permitted?.amount ?? -1) !== want.totalRaw) fail(`금액 ${message.permitted?.amount}`);
    if (!sameAddr(message.spender, want.token.permit2_spender)) fail(`spender ${message.spender} (기대 ${want.token.permit2_spender})`);
    return;
  }
  fail(`모르는 결제 방식 ${want.protocol}`);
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
  /** 구매자가 알고 있는 수취 주소. 서명할 데이터와 다르면 중단한다 */
  expectedPayTo: string;
  /** 구매자가 동의한 주문 금액 */
  amountRaw: bigint;
  /** 주문 금액 위에 붙는 수수료(가스 대납 등)를 어디까지 허용할지 */
  maxFeeRaw: bigint;
  /** 주문의 유효 기한. 승인이 늦어져 기한이 얼마 남지 않았으면 서명·제출하지 않고 OrderStale을 낸다 */
  expiresAt?: string;
  approve: ApproveFn;
  log: LogFn;
  actor: string;
}

export const DEFAULT_MAX_FEE_RAW = BigInt(Math.round(Number(process.env.MAX_HSP_FEE_USDC ?? "0.5") * 1_000_000));

/** 구매 측: prepare -> 검증 -> 승인 -> 서명 -> finalize -> 승인 -> submit. 견적 만료(30043)면 prepare부터 다시. */
export async function payOrder(hsp: HspClient, p: PayParams): Promise<{ submitted: Json | null; totalRaw: bigint }> {
  const { log, actor } = p;
  const tag = `[HSP ${hsp.mode}]`;
  const config = await hsp.getChainConfig(buildArgs("get_chain_config", hsp.inputSchema("get_chain_config"), {}));
  const { token, network } = selectPayToken(config);
  const protocol = token.payment_protocol;
  // 사람의 승인을 기다리는 동안 시간이 흐른다. 승인 뒤에 주문의 남은 시간을 다시 본다.
  const checkFresh = () => {
    if (p.expiresAt !== undefined && Date.now() > Date.parse(p.expiresAt) - ORDER_MIN_REMAINING_MS) throw new OrderStale(p.flowId, p.expiresAt);
  };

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
      log(actor, "hsp.prepare_payment", `${tag} 결제 준비: 총 ${formatUsdc(totalRaw)} ${token.symbol} (주문 ${formatUsdc(p.amountRaw)} USD, 환율·수수료 차이 ${formatUsdc(feeRaw)})`, {
        hsp: hsp.mode,
        flow_id: p.flowId,
        token_total_raw: totalRaw,
        order_amount_raw: p.amountRaw,
        fee_raw: feeRaw,
        response_keys: Object.keys(prep),
      });

      // 주문은 USD 금액이고 토큰 수량은 HSP의 환율로 정해진다. 환율에 따라 주문 금액보다 조금 적을 수도 있다.
      // 구매자에게 위험한 것은 더 많이 내는 쪽이므로 위쪽만 막는다.
      if (feeRaw > p.maxFeeRaw) {
        throw new Error(`주문 금액보다 ${formatUsdc(feeRaw)} 더 내야 합니다 (수수료). 허용 한도 ${formatUsdc(p.maxFeeRaw)}를 넘습니다. 서명하지 않습니다.`);
      }
      checkTypedData(eip712, { protocol, payer: p.account.address, payTo: p.expectedPayTo, token, totalRaw });

      const details = {
        "수취 주소": p.expectedPayTo,
        "지불 주소": p.account.address,
        token_total_raw: `${totalRaw} (${formatUsdc(totalRaw)} ${token.symbol}, 주문 ${formatUsdc(p.amountRaw)} USD)`,
        "토큰": `${token.symbol} ${token.address} (${network.display_name ?? network.name}, ${protocol})`,
        flow_id: p.flowId,
        "HSP 실행": hsp.mode === "live" ? "실제(live)" : "모의(mock)",
      };
      if (!(await p.approve("결제 서명", details))) throw new ApprovalDenied("서명");
      checkFresh();

      // 받은 eip712 데이터를 고치지 않고 그대로 서명한다.
      const signature = await p.account.signTypedData(eip712);
      log(actor, "hsp.sign", `${tag} EIP-712 서명 완료 (${eip712.primaryType})`, { hsp: hsp.mode, flow_id: p.flowId });

      // 서명과 prepare_payment가 준 값을 그대로 넘긴다 (스키마에 있는 필드만).
      const fin = await hsp.finalizePayment(buildArgs("finalize_payment", hsp.inputSchema("finalize_payment"), { ...prep, signature }));
      pick("finalize_payment", fin, "payment_mandate_json");
      log(actor, "hsp.finalize_payment", `${tag} 결제 위임장 수신`, { hsp: hsp.mode, flow_id: p.flowId, response_keys: Object.keys(fin) });

      if (!(await p.approve("결제 제출", details))) throw new ApprovalDenied("제출");
      checkFresh();

      let submitted: Json | null = null;
      try {
        // payment_mandate_json을 고치지 않는다.
        submitted = await hsp.submitPayment(buildArgs("submit_payment", hsp.inputSchema("submit_payment"), { ...fin }));
      } catch (e) {
        if (e instanceof HspError) throw e;
        // 응답이 불확실하다. 새 주문을 만들지 않고 같은 flow_id를 조회하도록 넘긴다.
        log(actor, "hsp.submit_payment.uncertain", `${tag} 제출 응답 불확실: ${(e as Error).message}. 같은 flow_id를 조회합니다`, {
          hsp: hsp.mode,
          flow_id: p.flowId,
        });
        return { submitted: null, totalRaw };
      }
      log(actor, "hsp.submit_payment", `${tag} 결제 제출됨`, { hsp: hsp.mode, flow_id: p.flowId, response: submitted });
      return { submitted, totalRaw };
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

/** 승인이 늦어져 주문의 유효 기한이 얼마 남지 않았다. 아무것도 제출하지 않았다. 새 주문을 받아야 한다 */
export class OrderStale extends Error {
  constructor(
    readonly flowId: string,
    readonly expiresAt: string,
  ) {
    super(`주문의 유효 기한(${expiresAt})이 ${ORDER_MIN_REMAINING_MS / 60_000}분도 남지 않았습니다 (flow_id ${flowId}). 제출하지 않았습니다. 새 주문이 필요합니다.`);
    this.name = "OrderStale";
  }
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

export type FinalitySource = "hsp" | "hsp-gateway" | "onchain" | "hsp-gateway+onchain";

export interface FinalizedPayment {
  status: string;
  /**
   * 확정을 확인한 HSP 응답. query_payment의 응답이거나,
   * 대체 경로(gateway)일 때는 query_payment의 마지막 정상 응답에 게이트웨이의 결제 기록을 넣은 것.
   */
  response: Json;
  ref: PaymentRef;
  elapsedMs: number;
  /**
   * 확정을 무엇으로 확인했는가.
   * hsp: MCP query_payment의 payment-finalized (기본)
   * hsp-gateway: HSP 게이트웨이의 결제 상태 API의 payment-finalized (대체 경로)
   * onchain: 결제 체인에서 직접 확인 (대체 경로)
   */
  finalitySource: FinalitySource;
  /** 대체 경로일 때: query_payment가 마지막으로 준 상태와 그 뒤의 오류 */
  mcp?: { lastStatus: string; error: string };
  /** 대체 경로(onchain)일 때: 체인에서 확인한 내용 */
  onchain?: { txHash: string; blockNumber: bigint; finalizedBlock: bigint; transferredRaw: bigint };
}

/** HSP의 MCP 조회 도구가 블록 포함 뒤에 오류를 낸다. 확정 여부를 그 도구로는 알 수 없다. */
export class HspQueryUnavailable extends Error {
  constructor(
    readonly flowId: string,
    readonly lastStatus: string,
    readonly txHash: string | undefined,
    readonly hspError: string,
  ) {
    super(
      `HSP의 query_payment가 ${lastStatus} 이후 조회 오류를 냅니다 (${hspError}). flow_id ${flowId}` +
        (txHash ? `, 거래 ${txHash}` : "") +
        `. payment-finalized를 확인하지 못했으므로 장부에 기록하지 않습니다. ` +
        `HSP 게이트웨이의 결제 상태나 체인에서 확정을 확인하려면 HSP_FINALITY_FALLBACK=gateway,onchain 으로 실행하세요 (README 참고).`,
    );
    this.name = "HspQueryUnavailable";
  }
}

/** 확인한 내용이 주문과 다르다. 다시 조회해도 달라지지 않는다 */
export class SettlementMismatch extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SettlementMismatch";
  }
}

/** 조회가 이만큼 연속으로 실패하면 멈춘다 (live 15초 간격이면 5분) */
const MAX_CONSECUTIVE_ERRORS = 20;

/** 응답에서 결제 거래 해시를 찾는다 */
export function paymentTxOf(response: Json | undefined): string | undefined {
  if (!response) return undefined;
  const pay = ((response.payment as Json | undefined) ?? {}) as Json;
  return [pay.tx_signature, pay.tx_hash, pay.transaction_hash, response.tx_hash].find((v) => typeof v === "string" && v.length > 0) as
    | string
    | undefined;
}

/**
 * query_payment가 주문을 찾는 단계에서 내는 오류. 결제 자체의 상태와는 별개다 (실제 서버에서 본 두 가지):
 *  - "gateway code 30001: payment invalid": 결제가 확정된 뒤
 *  - "gateway code 10003: payment timeout": 주문의 유효 기한(cart_expiry)이 지난 뒤.
 *    기한 직전에 제출된 결제는 체인에서 그대로 진행되고, 게이트웨이의 결제 기록도 계속 갱신된다
 */
const isOrderLookupError = (e: unknown): e is HspError =>
  e instanceof HspError && (e.code === 30001 || /payment (invalid|timeout)/i.test(e.message));
const ON_CHAIN_STATUSES = ["payment-included", "payment-safe"];
const FAILED_STATUS = /fail|reject|cancel|expire|timeout/i;

/** 확정 대기 중에 본 것. 여러 번 나눠 기다릴 때 이어받는다 */
export interface WaitState {
  /** query_payment가 마지막으로 준 상태 */
  last: string;
  /** query_payment의 마지막 정상 응답 */
  lastGood?: Json;
  lastGateway?: string;
  fallbackAnnounced?: boolean;
  /** 연속으로 실패한 조회 횟수 */
  consecutiveErrors?: number;
}

/** flow_id로 HSP 게이트웨이의 결제 기록을 읽는다 (HSP 결제 페이지가 쓰는 결제 상태 API) */
export type GatewayPaymentFetcher = (flowId: string) => Promise<Json>;

/**
 * create_order가 돌려준 payment_url의 주소에서 결제 상태 API를 부르는 함수를 만든다.
 * GET {origin}/api/v1/payment/flow/{flow_id} -> { code, msg, data }
 */
export function gatewayPaymentFetcher(paymentUrl: string): GatewayPaymentFetcher {
  const origin = new URL(paymentUrl).origin;
  return async (flowId) => {
    const url = `${origin}/api/v1/payment/flow/${encodeURIComponent(flowId)}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
    const body = (await res.json()) as { code?: number; msg?: string; data?: Json };
    if (!res.ok || body.code !== 0 || !body.data) {
      throw new HspError(`HSP 게이트웨이 결제 상태 조회 실패 (${url}): HTTP ${res.status}, code ${body.code}, ${body.msg}`, "gateway.payment_flow", body.code, body);
    }
    return body.data;
  };
}

/**
 * 대체 경로. HSP의 query_payment가 주문 조회 오류(30001 payment invalid, payment timeout)를 낼 때만 쓴다.
 * 준 항목은 모두 통과해야 확정으로 본다.
 */
export interface FinalityFallback {
  /** HSP 게이트웨이의 결제 상태 API에서 payment-finalized를 확인한다 */
  gateway?: GatewayPaymentFetcher;
  /** 결제 체인에서 거래의 성공, 전송, 확정을 직접 확인한다 */
  chain?: { verifier: ChainVerifier; token: string; payer: string; payTo: string; minRaw: bigint };
}

/**
 * query_payment를 주기적으로 조회한다 (live 15초). payment-finalized일 때만 돌아온다.
 * payment-safe는 확정이 아니다.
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
    /** 이 주문의 payment_request_id. 게이트웨이 기록이 이 주문의 것인지 확인하는 데 쓴다 */
    paymentRequestId?: string;
    /** 여러 번 나눠 기다릴 때 앞선 호출에서 본 상태를 이어받는다 (같은 객체를 다시 넘긴다) */
    state?: WaitState;
  },
): Promise<FinalizedPayment> {
  const interval = p.intervalMs ?? (hsp.mode === "live" ? 15_000 : Number(process.env.MOCK_HSP_POLL_MS ?? 150));
  const timeout = p.timeoutMs ?? (hsp.mode === "live" ? 20 * 60_000 : 60_000);
  const start = Date.now();
  const tag = `[HSP ${hsp.mode}]`;
  const fb = p.fallback && (p.fallback.gateway || p.fallback.chain) ? p.fallback : undefined;
  const st = p.state ?? { last: "" };
  for (;;) {
    try {
      const polled = await pollOnce();
      st.consecutiveErrors = 0;
      if (isFinalized(polled)) return polled;
    } catch (e) {
      // 결과가 확정적으로 나쁜 경우는 바로 올린다
      if (e instanceof PaymentFailed || e instanceof HspQueryUnavailable || e instanceof SettlementMismatch) throw e;
      if (isOrderLookupError(e)) throw e; // 대체 경로로 확인할 수 없는 주문 조회 오류 (30001, payment timeout)
      // 그 밖의 오류(네트워크, 일시적 서버 오류)는 잠깐의 문제일 수 있다. 계속 조회하되 연속으로 쌓이면 멈춘다.
      st.consecutiveErrors = (st.consecutiveErrors ?? 0) + 1;
      if (st.consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) throw e;
      if (st.consecutiveErrors === 1) {
        p.log(p.actor, "hsp.poll_error", `${tag} 조회 중 오류: ${(e as Error).message.split("\n")[0]}. 계속 조회합니다`, {
          hsp: hsp.mode,
          flow_id: p.flowId,
          error: (e as Error).message,
        });
      }
    }
    if (Date.now() - start > timeout) throw new WaitTimeout(p.flowId, st.last || st.lastGateway || "확인 중");
    await new Promise((r) => setTimeout(r, interval));
  }

  function isFinalized(x: Json | FinalizedPayment): x is FinalizedPayment {
    return (x as FinalizedPayment).finalitySource !== undefined;
  }

  /** 한 번 조회한다. 확정을 확인했으면 FinalizedPayment를, 아직이면 빈 객체를 돌려준다 */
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
      // 주문 조회 오류(30001 payment invalid, payment timeout)만 따로 다룬다. 그 밖의 오류는 그대로 올린다.
      if (!isOrderLookupError(e)) throw e;
      const knownTx = paymentTxOf(st.lastGood);
      const sawOnChain = ON_CHAIN_STATUSES.includes(st.last);
      // 대체 경로가 없으면: 블록 포함 뒤의 오류는 알기 쉽게 설명하고 멈춘다
      if (!fb) throw sawOnChain ? new HspQueryUnavailable(p.flowId, st.last, knownTx, e.message) : e;
      // 체인만으로 확인하려면 HSP가 알려 준 거래 해시가 있어야 한다
      if (!fb.gateway && !(sawOnChain && knownTx)) throw sawOnChain ? new HspQueryUnavailable(p.flowId, st.last, knownTx, e.message) : e;

      if (!st.fallbackAnnounced) {
        const how = [fb.gateway && "HSP 게이트웨이의 결제 상태", fb.chain && "결제 체인"].filter(Boolean).join("와 ");
        p.log(p.actor, "hsp.query_payment.error", `${tag} query_payment 조회 오류 (${e.message}). 마지막으로 본 상태는 ${st.last || "없음"}. ${how}에서 확정을 확인합니다`, {
          hsp: hsp.mode,
          flow_id: p.flowId,
          last_status: st.last || null,
          hsp_error: e.message,
          tx: knownTx ?? null,
        });
        st.fallbackAnnounced = true;
      }

      // 1) HSP 게이트웨이의 결제 기록
      let txHash = knownTx;
      let gatewayRecord: Json | undefined;
      if (fb.gateway) {
        const rec = await fb.gateway(p.flowId);
        const status = String(pick("gateway.payment_flow", rec, "status"));
        if (status !== st.lastGateway) {
          p.log(p.actor, "hsp.gateway_status", `${tag} 게이트웨이의 결제 상태 ${status}` + (rec.status_reason ? ` (${String(rec.status_reason)})` : ""), {
            hsp: hsp.mode,
            flow_id: p.flowId,
            status,
            response: rec,
          });
          st.lastGateway = status;
        }
        // 이 주문의 기록이 맞는지 확인한다
        const wantReq = p.paymentRequestId ?? (st.lastGood?.payment_request_id as string | undefined);
        if (wantReq && rec.payment_request_id && rec.payment_request_id !== wantReq) {
          throw new SettlementMismatch(`게이트웨이의 payment_request_id(${String(rec.payment_request_id)})가 주문(${wantReq})과 다릅니다.`);
        }
        if (FAILED_STATUS.test(status)) throw new PaymentFailed(p.flowId, status);
        if (status === FINAL_STATUS) {
          if (typeof rec.tx_signature !== "string" || !rec.tx_signature) throw new SettlementMismatch("게이트웨이의 확정 기록에 거래 해시가 없습니다.");
          if (knownTx && !sameAddr(rec.tx_signature, knownTx)) {
            throw new SettlementMismatch(`게이트웨이의 거래 해시(${rec.tx_signature})가 query_payment가 알려 준 것(${knownTx})과 다릅니다.`);
          }
          gatewayRecord = rec;
          txHash = rec.tx_signature;
        }
      }

      // 2) 결제 체인
      let chain: FinalizedPayment["onchain"];
      if (fb.chain && txHash && (!fb.gateway || gatewayRecord)) {
        const c = await fb.chain.verifier.check({ txHash, token: fb.chain.token, from: fb.chain.payer, to: fb.chain.payTo });
        if (!c.success) throw new PaymentFailed(p.flowId, "체인에서 거래 실패");
        if (c.transferredRaw < fb.chain.minRaw) {
          throw new SettlementMismatch(`체인 확인 실패: 거래 ${txHash}에서 옮겨진 수량 ${c.transferredRaw}이 필요한 수량 ${fb.chain.minRaw}보다 적습니다.`);
        }
        if (c.finalized) {
          chain = { txHash, blockNumber: c.blockNumber, finalizedBlock: c.finalizedBlock, transferredRaw: c.transferredRaw };
          p.log(p.actor, "chain.finalized", `체인에서 확정 확인: 거래 블록 ${c.blockNumber} ≤ 확정 블록 ${c.finalizedBlock}, ${formatUsdc(c.transferredRaw)} 전송 확인`, {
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
          // 게이트웨이 기록이 있으면 그것이 HSP의 최신 결제 기록이다. 없으면 query_payment의 마지막 정상 응답을 그대로 둔다.
          response: gatewayRecord ? { ...base, status: gatewayRecord.status, payment: gatewayRecord } : base,
          ref: paymentRefOf(hsp.mode, p.flowId),
          elapsedMs: Date.now() - start,
          finalitySource,
          mcp: { lastStatus: st.last || "조회 못 함", error: e.message },
          onchain: chain,
        };
      }
    }

    if (res) {
      const status = String(pick("query_payment", res, "status"));
      st.lastGood = res;
      if (status !== st.last) {
        p.log(p.actor, "hsp.query_payment", `${tag} 결제 상태 ${status}`, {
          hsp: hsp.mode,
          flow_id: p.flowId,
          status,
          // 실제 응답을 그대로 남긴다 (거래 해시 등)
          response: res,
        });
        st.last = status;
      }
      if (status === FINAL_STATUS) {
        return { status, response: res, ref: paymentRefOf(hsp.mode, p.flowId), elapsedMs: Date.now() - start, finalitySource: "hsp" };
      }
      if (FAILED_STATUS.test(status)) throw new PaymentFailed(p.flowId, status);
    }
    return {};
  }
}

/** 판매자가 허용하는 환율 차이: 받은 토큰 수량이 주문 USD 금액보다 이 비율까지 적어도 된다 (2%) */
export const SELLER_SHORTFALL_BPS = 200n;

/**
 * 판매 측: 확정된 결제가 이 주문의 것인지 query_payment 응답으로 확인한다.
 * 응답에 있는 값만 검사한다. 다르면 장부에 기록하지 않도록 오류를 낸다.
 */
export function verifySettlement(
  response: Json,
  want: { order: Order; payer: string },
): { paidRaw?: bigint; payer?: string; txHash?: string } {
  const { order } = want;
  const pay = ((response.payment as Json | undefined) ?? {}) as Json;
  const fail = (why: string) => {
    throw new Error(`결제 확인 실패 (flow_id ${order.flowId}): ${why}. 장부에 기록하지 않습니다.`);
  };
  if (response.attribution_verified === false) fail("HSP가 상점 이름을 확인하지 못함 (attribution_verified: false)");

  const paidTo = pay.to_pay_address ?? response.pay_to;
  if (typeof paidTo === "string" && !sameAddr(paidTo, order.payTo)) fail(`수취 주소 ${paidTo}`);
  const payer = pay.payer_address ?? response.payer;
  if (typeof payer === "string" && !sameAddr(payer, want.payer)) fail(`지불 주소 ${payer} (기대 ${want.payer})`);
  const tokenAddr = pay.token_address;
  if (typeof tokenAddr === "string" && !sameAddr(tokenAddr, order.token)) fail(`토큰 ${tokenAddr}`);
  const reqId = pay.payment_request_id ?? response.payment_request_id;
  if (typeof reqId === "string" && reqId !== order.paymentRequestId) fail(`payment_request_id ${reqId}`);

  const usd = pay.usd_amount;
  if (typeof usd === "string" && parseUnits(usd, 6) !== order.amountRaw) fail(`USD 금액 ${usd} (주문 ${formatUsdc(order.amountRaw)})`);

  let paidRaw: bigint | undefined;
  if (response.token_total_raw !== undefined && response.token_total_raw !== null) paidRaw = BigInt(String(response.token_total_raw));
  else if (typeof pay.pay_amount === "string") paidRaw = parseUnits(pay.pay_amount, 6);
  if (paidRaw !== undefined) {
    const floor = order.amountRaw - (order.amountRaw * SELLER_SHORTFALL_BPS) / 10_000n;
    if (paidRaw < floor) fail(`받은 수량 ${formatUsdc(paidRaw)}가 주문 ${formatUsdc(order.amountRaw)}보다 2% 넘게 적음`);
  }

  return { paidRaw, payer: typeof payer === "string" ? payer : undefined, txHash: paymentTxOf(response) };
}
