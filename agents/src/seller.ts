/**
 * 판매 에이전트 (HTTP 서버).
 *
 * 보수형과 공격형은 같은 코드에 설정만 다르게 준다.
 * - 구매 에이전트의 요청을 받아 장부를 조회하고 policy.ts로 판정한 뒤 조건을 돌려준다.
 * - 선불, 상환, 대납은 HSP 주문을 만들어 주고, 결제 확정을 직접 확인한 뒤 장부에 기록한다.
 * - 외상은 구매자(와 보증인)의 서명을 받아 openIOU를 호출하고 상품을 먼저 준다.
 * - 기한이 지나면 markDefault를 호출하고, 보증인이 있으면 보증인 에이전트에게 대납을 청구한다.
 */
import { randomBytes } from "node:crypto";
import type { Address, Hex, LocalAccount } from "viem";
import {
  HspQueryUnavailable,
  PaymentFailed,
  SELLER_SHORTFALL_BPS,
  WaitTimeout,
  createOrder,
  gatewayPaymentFetcher,
  verifySettlement,
  waitFinalized,
  type ChainVerifier,
  type FinalityFallback,
  type FinalitySource,
  type GatewayPaymentFetcher,
  type HspClient,
  type Order,
  type WaitState,
} from "./hsp/index.js";
import { post, serve, type Served } from "./http.js";
import { IOU_STATUS_KO, ZERO_ADDRESS, sameAddr, termsFromWire, termsToWire, type Ledger, type LedgerWriter, type TermsWire } from "./ledger.js";
import { explain, type Explanation } from "./llm.js";
import type { LogFn } from "./log.js";
import { GUARANTEED_TERM_DAYS, assess, formatUsdc, type Applicant, type Decision, type SellerPolicy } from "./policy.js";

export interface Product {
  id: string;
  title: string;
  priceRaw: bigint;
}

export interface SellerConfig {
  policy: SellerPolicy;
  account: LocalAccount;
  /** 이 판매자가 기록을 믿는 채권자 목록. 점수의 가점은 이 목록의 기록만 반영한다 */
  trusted: Address[];
  products: Product[];
  /** HSP merchant_name. 주문 생성과 조회에 같은 값을 쓴다 */
  merchantName: string;
  /** 보증인 주소(소문자) -> 그 에이전트의 수신 주소(URL). 대납 청구에 쓴다 */
  directory?: Record<string, string>;
  /**
   * 대체 경로: HSP의 query_payment가 블록 포함 뒤 조회 오류를 낼 때 확정을 확인하는 방법.
   * 주지 않으면(기본) query_payment의 payment-finalized만 인정한다.
   */
  finalityFallback?: {
    /** HSP 게이트웨이의 결제 상태 API에서 payment-finalized를 확인한다 */
    gateway?: boolean;
    /** 결제 체인에서 직접 확인한다 */
    chainVerifier?: ChainVerifier;
    /** 테스트용: 게이트웨이 조회 함수를 바꿔 끼운다 */
    gatewayFetcher?: GatewayPaymentFetcher;
  };
}

export type OrderKind = "prepaid" | "repayment" | "guarantor_payment";

interface OrderRecord {
  kind: OrderKind;
  order: Order;
  payer: Address;
  productId?: string;
  iouId?: bigint;
  result?: SettleResult;
  settling?: Promise<SettleResult>;
  waitState?: WaitState;
}

export interface Delivery {
  productId: string;
  title: string;
  content: string;
}

export interface QuoteResponse {
  seller: string;
  sellerAddress: string;
  productId: string;
  priceRaw: string;
  decision: Decision;
  explanation: Explanation;
  /** 승인(또는 보증 승인)일 때만. 구매자와 보증인이 이 약정에 서명한다 */
  terms?: TermsWire;
}

export interface CreditResponse {
  iouId: string;
  dueAt: string;
  txHash: string;
  delivery: Delivery;
}

export interface OrderResponse {
  flowId: string;
  paymentRequestId: string;
  payTo: string;
  amountRaw: string;
  kind: OrderKind;
  hspMode: "live" | "mock";
  /** 결제 네트워크와 토큰 (HSP get_chain_config 기준) */
  network: string;
  token: string;
  tokenSymbol: string;
  protocol: string;
  /** 주문의 유효 기한 (ISO 시각) */
  expiresAt?: string;
}

/** 앞선 실행에서 만든 주문을 다시 넘겨받을 때의 모양 */
export interface RestoredOrder {
  kind: OrderKind;
  order: Order;
  payer: Address;
  productId?: string;
  iouId?: bigint;
  /** 앞선 실행에서 query_payment로 마지막으로 본 상태 */
  waitState?: WaitState;
}

export interface SettleResult {
  done: boolean;
  status: string;
  /** 장부 기록 트랜잭션 */
  txHash?: string;
  paymentRef?: string;
  delivery?: Delivery;
  /** 확정을 무엇으로 확인했는가 (hsp = query_payment의 payment-finalized) */
  finalitySource?: FinalitySource;
}

export interface SellerInfo {
  name: string;
  address: string;
  merchantName: string;
  hspMode: "live" | "mock";
  policy: SellerPolicy;
  trusted: string[];
  products: Array<{ id: string; title: string; priceRaw: string }>;
}

/** 약정 서명의 유효 시간. 보증은 사람이 승인해야 하므로 넉넉히 둔다 */
const SIG_VALID_SECONDS = 3600n;

export class SellerAgent {
  readonly actor: string;
  readonly writer: LedgerWriter;
  private orders = new Map<string, OrderRecord>();
  private server?: Served;
  url = "";

  constructor(
    readonly cfg: SellerConfig,
    readonly ledger: Ledger,
    readonly hsp: HspClient,
    readonly log: LogFn,
  ) {
    this.actor = `판매자:${cfg.policy.name}`;
    this.writer = ledger.as(cfg.account);
  }

  get address(): Address {
    return this.cfg.account.address;
  }
  get name(): string {
    return this.cfg.policy.name;
  }

  info(): SellerInfo {
    return {
      name: this.name,
      address: this.address,
      merchantName: this.cfg.merchantName,
      hspMode: this.hsp.mode,
      policy: this.cfg.policy,
      trusted: this.cfg.trusted,
      products: this.cfg.products.map((p) => ({ id: p.id, title: p.title, priceRaw: p.priceRaw.toString() })),
    };
  }

  private product(id: string): Product {
    const p = this.cfg.products.find((x) => x.id === id);
    if (!p) throw new Error(`없는 상품: ${id}`);
    return p;
  }

  private deliver(p: Product): Delivery {
    return {
      productId: p.id,
      title: p.title,
      content: `[${this.name} 판매자] ${p.title} 본문 (데모용 고정 텍스트)`,
    };
  }

  /** 장부에서 신청자의 통계와 판매자 기준 점수를 읽는다 */
  private async applicant(agent: Address): Promise<Applicant> {
    const [stats, score] = await Promise.all([
      this.ledger.statsOf(agent, this.cfg.trusted),
      this.ledger.scoreOf(agent, this.cfg.trusted),
    ]);
    return { stats, score };
  }

  /** 심사. 판정은 전부 policy.ts(코드)가 한다. */
  private async judge(buyer: Address, amount: bigint, guarantor?: Address) {
    const buyerApp = await this.applicant(buyer);
    const guarantorApp = guarantor && !sameAddr(guarantor, ZERO_ADDRESS) ? await this.applicant(guarantor) : undefined;
    const decision = assess(this.cfg.policy, buyerApp, amount, guarantorApp);
    return { decision, buyerApp, guarantorApp };
  }

  // ---------------------------------------------------------------- 후불 요청

  async quote(req: { buyer: string; productId: string; guarantor?: string }): Promise<QuoteResponse> {
    const product = this.product(req.productId);
    const buyer = req.buyer as Address;
    const guarantor = req.guarantor ? (req.guarantor as Address) : undefined;
    const { decision, buyerApp, guarantorApp } = await this.judge(buyer, product.priceRaw, guarantor);
    const scoreAll = await this.ledger.scoreAll(buyer);

    this.log(
      this.actor,
      "seller.assess",
      `${short(buyer)}의 ${product.title}(${formatUsdc(product.priceRaw)} USDC) 후불 요청 심사: 판매자 기준 점수 ${buyerApp.score}, 전체 기록 점수 ${scoreAll}` +
        (guarantorApp ? `, 보증인 ${short(guarantor!)} 점수 ${guarantorApp.score}` : ""),
      {
        buyer,
        product: product.id,
        price_raw: product.priceRaw,
        score_seller_view: buyerApp.score,
        score_all_records: scoreAll,
        stats: buyerApp.stats,
        guarantor: guarantor ?? null,
        guarantor_score: guarantorApp?.score ?? null,
      },
    );

    const explanation = await explain(this.cfg.policy, decision, { product: product.title });

    let terms: TermsWire | undefined;
    if (decision.kind === "approve" || decision.kind === "guarantee_approve") {
      terms = termsToWire({
        buyer,
        creditor: this.address,
        amount: product.priceRaw,
        termDays: BigInt(decision.termDays),
        guarantor: decision.kind === "guarantee_approve" ? guarantor! : ZERO_ADDRESS,
        nonce: BigInt(`0x${randomBytes(16).toString("hex")}`),
        sigDeadline: (await this.ledger.now()) + SIG_VALID_SECONDS,
      });
    }

    this.log(this.actor, "seller.decision", explanation.rationale, {
      buyer,
      product: product.id,
      decision,
      explanation_source: explanation.source,
      message: explanation.message,
    });

    return {
      seller: this.name,
      sellerAddress: this.address,
      productId: product.id,
      priceRaw: product.priceRaw.toString(),
      decision,
      explanation,
      terms,
    };
  }

  /** 서명된 약정을 받아 외상을 열고 상품을 먼저 준다. 여기서 다시 심사한다(이전 견적을 믿지 않는다). */
  async openCredit(req: { productId: string; terms: TermsWire; buyerSig: string; guarantorSig?: string }): Promise<CreditResponse> {
    const product = this.product(req.productId);
    const terms = termsFromWire(req.terms);
    if (!sameAddr(terms.creditor, this.address)) throw new Error("이 판매자 앞으로 된 약정이 아닙니다.");
    if (terms.amount !== product.priceRaw) throw new Error("약정 금액이 상품 가격과 다릅니다.");

    const guaranteed = !sameAddr(terms.guarantor, ZERO_ADDRESS);
    const { decision } = await this.judge(terms.buyer, terms.amount, guaranteed ? terms.guarantor : undefined);
    const ok =
      (decision.kind === "approve" && !guaranteed && terms.termDays === BigInt(decision.termDays)) ||
      (decision.kind === "guarantee_approve" && guaranteed && terms.termDays === BigInt(GUARANTEED_TERM_DAYS));
    if (!ok) {
      this.log(this.actor, "seller.credit_refused", `외상 개설 거절: 재심사 결과 ${decision.kind}`, { decision, terms });
      throw new Error(`외상을 열 수 없습니다 (재심사 결과: ${decision.kind}).`);
    }

    const { hash, iouId } = await this.writer.openIOU(terms, req.buyerSig as Hex, (req.guarantorSig ?? "0x") as Hex);
    const iou = await this.ledger.getIOU(iouId);
    this.log(
      this.actor,
      "ledger.openIOU",
      `외상 #${iouId} 개설: ${short(terms.buyer)}에게 ${formatUsdc(terms.amount)} USDC, 기한 ${terms.termDays}일` +
        (guaranteed ? `, 보증인 ${short(terms.guarantor)}` : "") +
        `. 상품을 먼저 전달`,
      { iou_id: iouId, buyer: terms.buyer, guarantor: guaranteed ? terms.guarantor : null, amount_raw: terms.amount, due_at: iou.dueAt, tx: hash },
    );
    return { iouId: iouId.toString(), dueAt: iou.dueAt.toString(), txHash: hash, delivery: this.deliver(product) };
  }

  // ---------------------------------------------------------------- HSP 결제

  /** 선불, 상환, 대납용 HSP 주문을 만든다 */
  async createPaymentOrder(req: { kind: OrderKind; payer: string; productId?: string; iouId?: string }): Promise<OrderResponse> {
    const payer = req.payer as Address;
    let amountRaw: bigint;
    let description: string;
    const rec: Partial<OrderRecord> = { kind: req.kind, payer };

    if (req.kind === "prepaid") {
      const product = this.product(req.productId ?? "");
      amountRaw = product.priceRaw;
      rec.productId = product.id;
      description = `선불: ${product.title}`;
    } else {
      const iou = await this.ledger.getIOU(BigInt(req.iouId ?? "0"));
      if (!sameAddr(iou.creditor, this.address)) throw new Error("이 판매자의 외상이 아닙니다.");
      if (req.kind === "repayment") {
        if (iou.status !== "Open") throw new Error(`상환할 수 없는 상태입니다: ${IOU_STATUS_KO[iou.status]}`);
        if (!sameAddr(iou.buyer, payer)) throw new Error("이 외상의 구매자가 아닙니다.");
        description = `외상 #${iou.id} 상환`;
      } else {
        if (iou.status !== "GuarantorDue") throw new Error(`대납할 수 없는 상태입니다: ${IOU_STATUS_KO[iou.status]}`);
        if (!sameAddr(iou.guarantor, payer)) throw new Error("이 외상의 보증인이 아닙니다.");
        description = `외상 #${iou.id} 보증 대납`;
      }
      amountRaw = iou.amount;
      rec.iouId = iou.id;
    }

    const order = await createOrder(
      this.hsp,
      { merchantName: this.cfg.merchantName, payTo: this.address, amountRaw, description },
      this.log,
      this.actor,
    );
    this.orders.set(order.flowId, { ...(rec as OrderRecord), order });
    return {
      flowId: order.flowId,
      paymentRequestId: order.paymentRequestId,
      payTo: this.address,
      amountRaw: amountRaw.toString(),
      kind: req.kind,
      hspMode: this.hsp.mode,
      network: order.network,
      token: order.token,
      tokenSymbol: order.tokenSymbol,
      protocol: order.protocol,
      expiresAt: order.expiresAt,
    };
  }

  /**
   * 앞선 실행(프로세스)에서 이 판매자가 만든 주문을 다시 넘겨받는다. 주문 기록은 메모리에만 있어서,
   * 결제가 제출된 뒤 프로세스가 끝나면 사라진다. 넘겨받은 뒤의 확정 확인과 장부 기록은 settle()이 평소대로 한다.
   */
  restoreOrder(r: RestoredOrder): void {
    const { order } = r;
    if (!sameAddr(order.payTo, this.address)) throw new Error(`이 판매자의 주문이 아닙니다: 수취 주소 ${order.payTo}`);
    if (order.merchantName !== this.cfg.merchantName) throw new Error(`상점 이름이 다릅니다: ${order.merchantName}`);
    if (order.mode !== this.hsp.mode) throw new Error(`HSP 실행 방식이 다릅니다: 주문은 ${order.mode}, 지금은 ${this.hsp.mode}`);
    if (this.orders.has(order.flowId)) throw new Error(`이미 가지고 있는 주문입니다: ${order.flowId}`);
    if (r.kind === "prepaid") {
      const product = this.product(r.productId ?? "");
      if (product.priceRaw !== order.amountRaw) throw new Error(`주문 금액이 상품 가격과 다릅니다: ${order.amountRaw} / ${product.priceRaw}`);
    } else if (r.iouId === undefined) {
      throw new Error("상환과 대납 주문은 외상 번호가 있어야 합니다.");
    }
    this.orders.set(order.flowId, { kind: r.kind, order, payer: r.payer, productId: r.productId, iouId: r.iouId, waitState: r.waitState });
  }

  /**
   * 결제 확정을 판매자가 직접 확인하고 장부에 기록한다.
   * waitMs 안에 확정되지 않으면 done: false를 돌려준다. 구매 측이 다시 부르면 된다.
   */
  async settle(req: { flowId: string; waitMs?: number }): Promise<SettleResult> {
    const rec = this.orders.get(req.flowId);
    if (!rec) throw new Error(`이 판매자가 만든 주문이 아닙니다: ${req.flowId}`);
    if (rec.result?.done) return rec.result;
    if (rec.settling) return rec.settling;
    rec.settling = this.doSettle(rec, req.waitMs ?? 30_000).finally(() => {
      rec.settling = undefined;
    });
    return rec.settling;
  }

  /** 이 주문에 쓸 대체 경로. 설정이 없으면 undefined (기본: query_payment만 인정) */
  private fallbackFor(rec: OrderRecord): FinalityFallback | undefined {
    const cfg = this.cfg.finalityFallback;
    if (!cfg) return undefined;
    const { order } = rec;
    const gateway = cfg.gatewayFetcher ?? (cfg.gateway && order.paymentUrl ? gatewayPaymentFetcher(order.paymentUrl) : undefined);
    const chain = cfg.chainVerifier && {
      verifier: cfg.chainVerifier,
      token: order.token,
      payer: rec.payer,
      payTo: order.payTo,
      minRaw: order.amountRaw - (order.amountRaw * SELLER_SHORTFALL_BPS) / 10_000n,
    };
    return gateway || chain ? { gateway, chain } : undefined;
  }

  private async doSettle(rec: OrderRecord, waitMs: number): Promise<SettleResult> {
    const { order } = rec;
    let fin;
    try {
      fin = await waitFinalized(this.hsp, {
        flowId: order.flowId,
        merchantName: this.cfg.merchantName,
        log: this.log,
        actor: this.actor,
        timeoutMs: waitMs,
        fallback: this.fallbackFor(rec),
        paymentRequestId: order.paymentRequestId,
        // 구매 측이 /settle을 여러 번 부른다. 앞선 호출에서 본 상태를 이어받는다
        state: (rec.waitState ??= { last: "" }),
      });
    } catch (e) {
      if (e instanceof WaitTimeout) return { done: false, status: e.status };
      if (e instanceof HspQueryUnavailable) {
        this.log(this.actor, "hsp.query_unavailable", `[HSP ${this.hsp.mode}] ${e.message}`, {
          hsp: this.hsp.mode,
          flow_id: order.flowId,
          last_status: e.lastStatus,
          tx: e.txHash ?? null,
          hsp_error: e.hspError,
        });
      }
      if (e instanceof PaymentFailed) {
        this.log(this.actor, "hsp.payment_failed", `[HSP ${this.hsp.mode}] 결제 실패(${e.status}). 장부에 기록하지 않음`, {
          hsp: this.hsp.mode,
          flow_id: order.flowId,
          status: e.status,
        });
      }
      throw e;
    }

    // 확정된 결제가 이 주문의 것인지 응답으로 확인한다 (상점 이름, 수취·지불 주소, 토큰, 금액)
    const settled = verifySettlement(fin.response, { order, payer: rec.payer });

    // 확정을 무엇으로 확인했는지 로그에 구분해 남긴다
    const how: Record<string, string> = {
      hsp: "결제 확정 확인",
      "hsp-gateway": `query_payment는 ${fin.mcp?.lastStatus}까지 확인, 확정은 HSP 게이트웨이의 결제 상태(payment-finalized)로 확인`,
      onchain: `query_payment는 ${fin.mcp?.lastStatus}까지 확인, 확정은 체인에서 직접 확인 (블록 ${fin.onchain?.blockNumber})`,
      "hsp-gateway+onchain": `query_payment는 ${fin.mcp?.lastStatus}까지 확인, 확정은 HSP 게이트웨이의 결제 상태(payment-finalized)와 체인(블록 ${fin.onchain?.blockNumber})에서 확인`,
    };
    const confirmed = how[fin.finalitySource]!;
    const tag = `[HSP ${this.hsp.mode}]`;
    let txHash: Hex;
    let delivery: Delivery | undefined;
    const base = {
      hsp: this.hsp.mode,
      flow_id: order.flowId,
      payment_request_id: order.paymentRequestId,
      payment_ref: fin.ref.hash,
      payment_ref_raw: fin.ref.raw,
      amount_raw: order.amountRaw,
      token_paid_raw: settled.paidRaw ?? null,
      payment_tx: settled.txHash ?? null,
      network: order.network,
      finality_source: fin.finalitySource,
      last_query_payment_status: fin.mcp?.lastStatus ?? fin.status,
      query_payment_error: fin.mcp?.error ?? null,
    };

    if (rec.kind === "prepaid") {
      const product = this.product(rec.productId!);
      txHash = await this.writer.recordPrepaid(rec.payer, order.amountRaw, fin.ref.hash);
      delivery = this.deliver(product);
      this.log(
        this.actor,
        "ledger.recordPrepaid",
        `${tag} ${confirmed}. 선불 ${formatUsdc(order.amountRaw)} USDC 기록 (${short(rec.payer)}), 상품 전달. paymentRef 원문 ${fin.ref.raw}`,
        { ...base, buyer: rec.payer, tx: txHash },
      );
    } else if (rec.kind === "repayment") {
      txHash = await this.writer.recordRepayment(rec.iouId!, fin.ref.hash);
      const iou = await this.ledger.getIOU(rec.iouId!);
      this.log(
        this.actor,
        "ledger.recordRepayment",
        `${tag} ${confirmed}. 외상 #${rec.iouId} 상환 기록 (${formatUsdc(order.amountRaw)} USDC). paymentRef 원문 ${fin.ref.raw}`,
        { ...base, iou_id: rec.iouId, status: iou.status, tx: txHash },
      );
    } else {
      txHash = await this.writer.recordGuarantorPayment(rec.iouId!, fin.ref.hash);
      this.log(
        this.actor,
        "ledger.recordGuarantorPayment",
        `${tag} ${confirmed}. 외상 #${rec.iouId} 보증인 대납 기록 (${formatUsdc(order.amountRaw)} USDC). paymentRef 원문 ${fin.ref.raw}`,
        { ...base, iou_id: rec.iouId, guarantor: rec.payer, tx: txHash },
      );
    }

    rec.result = { done: true, status: fin.status, txHash, paymentRef: fin.ref.raw, delivery, finalitySource: fin.finalitySource };
    return rec.result;
  }

  // ---------------------------------------------------------------- 기한 관리

  /**
   * 이 판매자의 외상 중 기한과 유예가 지난 것을 부도 처리하고, 보증인이 있으면 대납을 청구한다.
   * 대납 기한까지 넘긴 보증인은 부도 처리한다.
   */
  async sweep(): Promise<{ defaulted: bigint[]; claimed: bigint[]; guarantorDefaulted: bigint[] }> {
    const out = { defaulted: [] as bigint[], claimed: [] as bigint[], guarantorDefaulted: [] as bigint[] };
    const now = await this.ledger.now();
    const day = await this.ledger.dayLength();
    for (const iou of await this.ledger.allIOUs()) {
      if (!sameAddr(iou.creditor, this.address)) continue;

      if (iou.status === "Open" && now > iou.dueAt + day) {
        const tx = await this.writer.markDefault(iou.id);
        out.defaulted.push(iou.id);
        const guaranteed = !sameAddr(iou.guarantor, ZERO_ADDRESS);
        this.log(
          this.actor,
          "ledger.markDefault",
          `외상 #${iou.id} 부도 처리: ${short(iou.buyer)}가 기한과 유예 안에 상환하지 않음` +
            (guaranteed ? `. 채무가 보증인 ${short(iou.guarantor)}에게 넘어감` : ""),
          { iou_id: iou.id, buyer: iou.buyer, guarantor: guaranteed ? iou.guarantor : null, amount_raw: iou.amount, tx },
        );
        if (guaranteed) {
          const inbox = this.cfg.directory?.[iou.guarantor.toLowerCase()];
          if (!inbox) {
            this.log(this.actor, "seller.claim_undeliverable", `보증인 ${short(iou.guarantor)}의 수신 주소를 몰라 청구하지 못함`, { iou_id: iou.id });
            continue;
          }
          this.log(this.actor, "seller.claim", `보증인 ${short(iou.guarantor)}에게 외상 #${iou.id}의 대납 ${formatUsdc(iou.amount)} USDC 청구`, {
            iou_id: iou.id,
            guarantor: iou.guarantor,
            amount_raw: iou.amount,
          });
          await post(`${inbox}/claim`, { iouId: iou.id.toString(), sellerUrl: this.url, sellerAddress: this.address });
          out.claimed.push(iou.id);
        }
      } else if (iou.status === "GuarantorDue" && now > iou.guarantorDueAt) {
        const tx = await this.writer.markGuarantorDefault(iou.id);
        out.guarantorDefaulted.push(iou.id);
        this.log(this.actor, "ledger.markGuarantorDefault", `외상 #${iou.id}: 보증인 ${short(iou.guarantor)}가 대납 기한을 넘겨 부도 처리`, {
          iou_id: iou.id,
          guarantor: iou.guarantor,
          tx,
        });
      }
    }
    return out;
  }

  // ---------------------------------------------------------------- HTTP

  async listen(port = 0): Promise<string> {
    this.server = await serve(
      {
        "GET /info": async () => this.info(),
        "POST /quote": (b) => this.quote(b),
        "POST /credit": (b) => this.openCredit(b),
        "POST /orders": (b) => this.createPaymentOrder(b),
        "POST /settle": (b) => this.settle(b),
      },
      port,
    );
    this.url = this.server.url;
    this.log(this.actor, "seller.listen", `${this.url}에서 대기 (HSP ${this.hsp.mode === "live" ? "실제" : "모의"} 실행)`, {
      url: this.url,
      address: this.address,
      hsp: this.hsp.mode,
    });
    return this.url;
  }

  async close() {
    await this.server?.close();
  }
}

export const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
