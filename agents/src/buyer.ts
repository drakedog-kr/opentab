/**
 * 구매 에이전트.
 *
 * - 상품을 요청하고, 받은 조건을 소유자가 정한 한도 안에서 수락하거나 거절한다.
 * - 외상 약정에 EIP-712로 서명한다. 보증 요청을 받으면 소유자 승인 후 보증에 서명한다.
 * - 선불, 상환, 대납을 HSP로 결제한다. 서명 전과 제출 전에 사람의 승인을 받는다.
 */
import type { Address, Hex, LocalAccount } from "viem";
import type { ApproveFn } from "./approve.js";
import { ApprovalDenied, DEFAULT_MAX_FEE_RAW, OrderStale, payOrder, type HspClient } from "./hsp/index.js";
import { get, post, serve, type Served } from "./http.js";
import { ZERO_ADDRESS, sameAddr, termsFromWire, type Ledger, type TermsWire } from "./ledger.js";
import type { LogFn } from "./log.js";
import { formatUsdc, reviveDecision } from "./policy.js";
import {
  short,
  type CreditResponse,
  type OrderKind,
  type OrderResponse,
  type QuoteResponse,
  type SellerInfo,
  type SettleResult,
} from "./seller.js";

/** 소유자가 정한 한도. 에이전트는 이 안에서만 움직인다 */
export interface OwnerLimits {
  /** 한 번에 결제할 수 있는 최대 금액 */
  maxPaymentRaw: bigint;
  /** 한 건의 외상으로 질 수 있는 최대 금액 */
  maxCreditRaw: bigint;
  /** 한 건의 보증으로 설 수 있는 최대 금액. 0이면 보증을 서지 않는다 */
  maxGuaranteeRaw: bigint;
  /** 보증을 서 줄 수 있는 상대 (소문자 주소). 비어 있으면 누구에게도 서지 않는다 */
  guaranteeFor: string[];
}

export interface BuyerConfig {
  name: string;
  account: LocalAccount;
  limits: OwnerLimits;
}

export interface SellerRef {
  url: string;
  info: SellerInfo;
}

const PAY_LABEL: Record<OrderKind, string> = { prepaid: "선불", repayment: "상환", guarantor_payment: "보증 대납" };

/** 제출은 끝났고 확정을 기다리는 결제 */
export interface PendingPayment {
  seller: SellerRef;
  kind: OrderKind;
  label: string;
  flowId: string;
}

export interface GuarantorRef {
  address: string;
  url: string;
}

export class BuyerAgent {
  readonly actor: string;
  private server?: Served;
  private background = new Set<Promise<unknown>>();
  url = "";

  constructor(
    readonly cfg: BuyerConfig,
    readonly ledger: Ledger,
    readonly hsp: HspClient,
    readonly approve: ApproveFn,
    readonly log: LogFn,
  ) {
    this.actor = `구매자:${cfg.name}`;
  }

  get address(): Address {
    return this.cfg.account.address;
  }

  async discover(url: string): Promise<SellerRef> {
    return { url, info: await get<SellerInfo>(`${url}/info`) };
  }

  // ---------------------------------------------------------------- 후불

  /** 후불(외상)을 요청하고 판매자의 조건을 받는다 */
  async requestCredit(seller: SellerRef, productId: string, guarantor?: GuarantorRef): Promise<QuoteResponse> {
    const product = seller.info.products.find((p) => p.id === productId);
    this.log(
      this.actor,
      "buyer.request_credit",
      `${seller.info.name} 판매자에게 ${product?.title ?? productId} 후불 요청` + (guarantor ? ` (보증인 ${short(guarantor.address)})` : ""),
      { seller: seller.info.name, product: productId, guarantor: guarantor?.address ?? null },
    );
    const quote = await post<QuoteResponse>(`${seller.url}/quote`, {
      buyer: this.address,
      productId,
      guarantor: guarantor?.address,
    });
    quote.decision = reviveDecision(quote.decision);
    this.log(this.actor, "buyer.offer_received", `${seller.info.name} 판매자의 답: ${quote.explanation.message}`, {
      seller: seller.info.name,
      decision: quote.decision,
    });
    return quote;
  }

  /** 승인된 조건을 수락한다: 약정에 서명하고(보증이면 보증인 서명도 받아) 외상을 연다 */
  async acceptCredit(seller: SellerRef, quote: QuoteResponse, guarantor?: GuarantorRef): Promise<CreditResponse> {
    if (!quote.terms) throw new Error("수락할 약정이 없습니다 (승인되지 않은 요청).");
    const terms = termsFromWire(quote.terms);

    // 소유자 한도와 약정 내용 확인
    if (!sameAddr(terms.buyer, this.address)) throw new Error("약정의 구매자가 내가 아닙니다.");
    if (!sameAddr(terms.creditor, seller.info.address)) throw new Error("약정의 채권자가 이 판매자가 아닙니다.");
    if (terms.amount !== BigInt(quote.priceRaw)) throw new Error("약정 금액이 상품 가격과 다릅니다.");
    if (terms.amount > this.cfg.limits.maxCreditRaw) {
      throw new Error(`소유자 한도 초과: 외상 ${formatUsdc(terms.amount)} USDC > ${formatUsdc(this.cfg.limits.maxCreditRaw)} USDC`);
    }
    const guaranteed = !sameAddr(terms.guarantor, ZERO_ADDRESS);
    if (guaranteed && (!guarantor || !sameAddr(guarantor.address, terms.guarantor))) {
      throw new Error("약정의 보증인이 요청한 보증인과 다릅니다.");
    }

    const buyerSig = await this.ledger.signTerms(this.cfg.account, terms);
    this.log(this.actor, "buyer.sign_terms", `외상 약정 서명: ${formatUsdc(terms.amount)} USDC, 기한 ${terms.termDays}일`, { terms: quote.terms });

    let guarantorSig: Hex | undefined;
    if (guaranteed) {
      this.log(this.actor, "buyer.ask_guarantee", `${short(terms.guarantor)}에게 보증 서명 요청`, { guarantor: terms.guarantor });
      const res = await post<{ guarantorSig: Hex }>(`${guarantor!.url}/guarantee-request`, {
        terms: quote.terms,
        sellerName: seller.info.name,
      });
      guarantorSig = res.guarantorSig;
    }

    const credit = await post<CreditResponse>(`${seller.url}/credit`, {
      productId: quote.productId,
      terms: quote.terms,
      buyerSig,
      guarantorSig,
    });
    this.log(this.actor, "buyer.credit_opened", `외상 #${credit.iouId} 성립. 상품 수령: ${credit.delivery.title}`, {
      iou_id: credit.iouId,
      due_at: credit.dueAt,
      delivery: credit.delivery,
    });
    return credit;
  }

  // ---------------------------------------------------------------- HSP 결제

  /** 선불로 구매한다 */
  async prepay(seller: SellerRef, productId: string): Promise<SettleResult> {
    return this.pay(seller, "prepaid", { productId });
  }

  /** 외상을 상환한다 */
  async repay(seller: SellerRef, iouId: string | bigint): Promise<SettleResult> {
    return this.pay(seller, "repayment", { iouId: iouId.toString() });
  }

  private async pay(seller: SellerRef, kind: OrderKind, extra: { productId?: string; iouId?: string }): Promise<SettleResult> {
    return this.finishPayment(await this.startPayment(seller, kind, extra));
  }

  /** 선불 결제를 제출까지만 한다. 확정은 finishPayment()로 기다린다 (여러 건을 함께 기다릴 때 쓴다). */
  startPrepay(seller: SellerRef, productId: string): Promise<PendingPayment> {
    return this.startPayment(seller, "prepaid", { productId });
  }

  /** 주문을 받고, 사람의 승인을 거쳐 서명하고 제출한다 */
  private async startPayment(seller: SellerRef, kind: OrderKind, extra: { productId?: string; iouId?: string }): Promise<PendingPayment> {
    const label = PAY_LABEL[kind];
    for (let attempt = 1; ; attempt++) {
      const order = await post<OrderResponse>(`${seller.url}/orders`, { kind, payer: this.address, ...extra });
      const amount = BigInt(order.amountRaw);
      if (amount > this.cfg.limits.maxPaymentRaw) {
        throw new Error(`소유자 한도 초과: 결제 ${formatUsdc(amount)} USDC > ${formatUsdc(this.cfg.limits.maxPaymentRaw)} USDC`);
      }
      this.log(this.actor, "buyer.pay_start", `${seller.info.name} 판매자에게 ${label} ${formatUsdc(amount)} USDC 결제 시작 (flow_id ${order.flowId})`, {
        kind,
        seller: seller.info.name,
        flow_id: order.flowId,
        amount_raw: amount,
        hsp: this.hsp.mode,
        // 실행이 중간에 끝났을 때 이 결제를 이어받는 데 쓴다 (scripts/lib/recover.ts)
        payer: this.address,
        product_id: extra.productId ?? null,
        iou_id: extra.iouId ?? null,
      });

      try {
        await payOrder(this.hsp, {
          flowId: order.flowId,
          account: this.cfg.account,
          expectedPayTo: seller.info.address,
          amountRaw: amount,
          maxFeeRaw: DEFAULT_MAX_FEE_RAW,
          expiresAt: order.expiresAt,
          approve: this.approve,
          log: this.log,
          actor: this.actor,
        });
      } catch (e) {
        // 승인이 늦어 주문의 유효 기한이 얼마 남지 않았다. 제출한 것은 없으니 새 주문을 한 번 받는다.
        if (!(e instanceof OrderStale) || attempt >= 2) throw e;
        this.log(this.actor, "buyer.order_stale", `승인을 기다리는 사이 주문의 유효 기한(${e.expiresAt})이 가까워짐. 제출하지 않고 새 주문을 받습니다`, {
          flow_id: order.flowId,
          expires_at: e.expiresAt,
        });
        continue;
      }
      return { seller, kind, label, flowId: order.flowId };
    }
  }

  /** 앞선 실행에서 제출까지 끝낸 결제의 확정을 이어서 기다린다. 다시 결제하지 않는다 */
  resumePayment(seller: SellerRef, kind: OrderKind, flowId: string): Promise<SettleResult> {
    return this.finishPayment({ seller, kind, label: PAY_LABEL[kind], flowId });
  }

  /** 확정은 판매자가 직접 확인한다. 확정되어 장부에 기록될 때까지 다시 묻는다. */
  async finishPayment(p: PendingPayment): Promise<SettleResult> {
    let failures = 0;
    for (;;) {
      let res: SettleResult;
      try {
        res = await post<SettleResult>(`${p.seller.url}/settle`, { flowId: p.flowId, waitMs: 30_000 });
        failures = 0;
      } catch (e) {
        // 결제는 이미 제출됐다. 판매자 쪽의 일시적 오류일 수 있으니 몇 번은 다시 묻는다.
        if (++failures >= 3) throw e;
        this.log(this.actor, "buyer.settle_retry", `${p.seller.info.name} 판매자의 확인이 실패함 (${(e as Error).message.split("\n")[0]}). 다시 묻습니다 (${failures}/3)`, {
          flow_id: p.flowId,
          error: (e as Error).message,
        });
        await new Promise((r) => setTimeout(r, this.hsp.mode === "live" ? 10_000 : 50));
        continue;
      }
      if (res.done) {
        this.log(
          this.actor,
          "buyer.pay_done",
          `${p.seller.info.name} 판매자에게 ${p.label} 완료` + (res.delivery ? `. 상품 수령: ${res.delivery.title}` : ""),
          { kind: p.kind, flow_id: p.flowId, payment_ref: res.paymentRef, ledger_tx: res.txHash },
        );
        return res;
      }
    }
  }

  // ---------------------------------------------------------------- 보증 (수신)

  /** 보증 요청을 받는다. 소유자 한도를 확인하고, 소유자 승인 후 서명한다. */
  async handleGuaranteeRequest(req: { terms: TermsWire; sellerName?: string }): Promise<{ guarantorSig: Hex }> {
    const terms = termsFromWire(req.terms);
    const lim = this.cfg.limits;
    const refuse = (why: string) => {
      this.log(this.actor, "guarantor.refuse", `보증 거절: ${why}`, { terms: req.terms });
      return new Error(`보증 거절: ${why}`);
    };
    if (!sameAddr(terms.guarantor, this.address)) throw refuse("약정의 보증인이 내가 아님");
    if (!lim.guaranteeFor.includes(terms.buyer.toLowerCase())) throw refuse("소유자가 허용한 상대가 아님");
    if (terms.amount > lim.maxGuaranteeRaw) {
      throw refuse(`소유자 한도 초과 (${formatUsdc(terms.amount)} > ${formatUsdc(lim.maxGuaranteeRaw)} USDC)`);
    }

    const ok = await this.approve(`[${this.cfg.name}의 소유자] 보증 서명`, {
      "보증 대상(구매자)": terms.buyer,
      "판매자(채권자)": `${req.sellerName ?? ""} ${terms.creditor}`.trim(),
      금액: `${formatUsdc(terms.amount)} USDC`,
      기한: `${terms.termDays}일`,
      주의: "구매자가 부도나면 이 금액을 대신 갚아야 하고 신용 점수가 80점 깎입니다",
    });
    if (!ok) throw refuse("소유자가 승인하지 않음");

    const guarantorSig = await this.ledger.signTerms(this.cfg.account, terms);
    this.log(this.actor, "guarantor.sign", `${short(terms.buyer)}의 외상 ${formatUsdc(terms.amount)} USDC를 보증 (소유자 승인 후 서명)`, {
      buyer: terms.buyer,
      creditor: terms.creditor,
      amount_raw: terms.amount,
    });
    return { guarantorSig };
  }

  /** 대납 청구를 받는다. 장부에서 사실인지 확인한 뒤 뒤에서 결제한다. whenIdle()로 끝을 기다릴 수 있다. */
  async handleClaim(req: { iouId: string; sellerUrl: string; sellerAddress: string }): Promise<{ accepted: boolean }> {
    const iou = await this.ledger.getIOU(BigInt(req.iouId));
    const refuse = (why: string) => {
      this.log(this.actor, "guarantor.claim_refused", `대납 청구 거절: ${why}`, { iou_id: req.iouId });
      return new Error(`대납 청구 거절: ${why}`);
    };
    if (iou.status !== "GuarantorDue") throw refuse(`장부 상태가 대납 대기가 아님 (${iou.status})`);
    if (!sameAddr(iou.guarantor, this.address)) throw refuse("이 외상의 보증인이 아님");
    if (!sameAddr(iou.creditor, req.sellerAddress)) throw refuse("청구한 판매자가 이 외상의 채권자가 아님");

    this.log(this.actor, "guarantor.claim_received", `외상 #${iou.id} 대납 청구 수신. 장부에서 부도와 보증 사실 확인. ${formatUsdc(iou.amount)} USDC 대납 진행`, {
      iou_id: iou.id,
      buyer: iou.buyer,
      amount_raw: iou.amount,
      guarantor_due_at: iou.guarantorDueAt,
    });

    const task = (async () => {
      const seller = await this.discover(req.sellerUrl);
      if (!sameAddr(seller.info.address, iou.creditor)) throw refuse("판매자 주소 불일치");
      return this.pay(seller, "guarantor_payment", { iouId: req.iouId });
    })();
    const tracked = task
      .catch((e) => {
        const why = e instanceof ApprovalDenied ? "소유자가 승인하지 않음" : (e as Error).message;
        this.log(this.actor, "guarantor.payment_failed", `대납 실패: ${why}`, { iou_id: req.iouId });
        this.lastBackgroundError = e as Error;
      })
      .finally(() => this.background.delete(tracked));
    this.background.add(tracked);
    return { accepted: true };
  }

  lastBackgroundError?: Error;

  /** 뒤에서 진행 중인 결제가 모두 끝날 때까지 기다린다 */
  async whenIdle(): Promise<void> {
    while (this.background.size > 0) await Promise.all([...this.background]);
    if (this.lastBackgroundError) {
      const e = this.lastBackgroundError;
      this.lastBackgroundError = undefined;
      throw e;
    }
  }

  // ---------------------------------------------------------------- HTTP

  async listen(port = 0): Promise<string> {
    this.server = await serve(
      {
        "GET /info": async () => ({ name: this.cfg.name, address: this.address }),
        "POST /guarantee-request": (b) => this.handleGuaranteeRequest(b),
        "POST /claim": (b) => this.handleClaim(b),
      },
      port,
    );
    this.url = this.server.url;
    return this.url;
  }

  ref(): GuarantorRef {
    return { address: this.address, url: this.url };
  }

  async close() {
    await this.server?.close();
  }
}
