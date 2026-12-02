/**
 * Buyer agent.
 *
 * - Requests a product and accepts or declines the conditions it receives, within the limits set by the owner.
 * - Signs the IOU terms with EIP-712. On a guarantee request, signs the guarantee after the owner approves.
 * - Pays prepayments, repayments and guarantor payments through HSP. Gets human approval before signing and before submitting.
 */
import type { Address, Hex, LocalAccount } from "viem";
import type { ApproveFn } from "./approve.js";
import { ApprovalDenied, DEFAULT_MAX_FEE_RAW, OrderStale, payOrder, type HspClient } from "./hsp/index.js";
import { get, post, serve, type Served } from "./http.js";
import { ZERO_ADDRESS, sameAddr, termsFromWire, type Ledger, type TermsWire } from "./ledger.js";
import type { LogFn } from "./log.js";
import { formatUsdc, reviveDecision } from "./policy.js";
import { receiptOf } from "./proofs.js";
import {
  short,
  type CreditResponse,
  type OrderKind,
  type OrderResponse,
  type QuoteResponse,
  type SellerInfo,
  type SettleResult,
} from "./seller.js";

/** Limits set by the owner. The agent acts only within them */
export interface OwnerLimits {
  /** Maximum amount it can pay in a single payment */
  maxPaymentRaw: bigint;
  /** Maximum amount it can owe on a single IOU */
  maxCreditRaw: bigint;
  /** Maximum amount it can guarantee on a single IOU. 0 means it gives no guarantee */
  maxGuaranteeRaw: bigint;
  /** Buyers it can guarantee (lowercase addresses). Empty means it guarantees no one */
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

const PAY_LABEL: Record<OrderKind, string> = { prepaid: "prepayment", repayment: "repayment", guarantor_payment: "guarantor payment" };

/** A payment that has been submitted and is waiting for finality */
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
  /**
   * Receipts of this agent's finalized HSP payments: the text "hsp:<mode>:<flow_id>" whose hash is the paymentRef on
   * the ledger. A seller that checks payment proofs asks HSP about each one (proofs.ts).
   */
  private receipts = new Set<string>();
  url = "";

  constructor(
    readonly cfg: BuyerConfig,
    readonly ledger: Ledger,
    readonly hsp: HspClient,
    readonly approve: ApproveFn,
    readonly log: LogFn,
  ) {
    this.actor = `Buyer:${cfg.name}`;
  }

  get address(): Address {
    return this.cfg.account.address;
  }

  /** Receipts kept from earlier runs (the agent's memory does not outlive the process) */
  addReceipts(receipts: Iterable<string>): void {
    for (const r of receipts) this.receipts.add(r);
  }

  heldReceipts(): string[] {
    return [...this.receipts];
  }

  async discover(url: string): Promise<SellerRef> {
    return { url, info: await get<SellerInfo>(`${url}/info`) };
  }

  // ---------------------------------------------------------------- Pay-later

  /** Requests pay-later (credit) and receives the seller's conditions */
  async requestCredit(seller: SellerRef, productId: string, guarantor?: GuarantorRef): Promise<QuoteResponse> {
    const product = seller.info.products.find((p) => p.id === productId);
    this.log(
      this.actor,
      "buyer.request_credit",
      `Requesting ${product?.title ?? productId} on pay-later from the ${seller.info.name} seller` + (guarantor ? ` (guarantor ${short(guarantor.address)})` : ""),
      { seller: seller.info.name, product: productId, guarantor: guarantor?.address ?? null },
    );
    const quote = await post<QuoteResponse>(`${seller.url}/quote`, {
      buyer: this.address,
      productId,
      guarantor: guarantor?.address,
      receipts: this.heldReceipts(),
    });
    quote.decision = reviveDecision(quote.decision);
    this.log(this.actor, "buyer.offer_received", `Answer from the ${seller.info.name} seller: ${quote.explanation.message}`, {
      seller: seller.info.name,
      decision: quote.decision,
    });
    return quote;
  }

  /** Accepts the approved conditions: signs the terms (and, for a guarantee, gets the guarantor's signature too) and opens the IOU */
  async acceptCredit(seller: SellerRef, quote: QuoteResponse, guarantor?: GuarantorRef): Promise<CreditResponse> {
    if (!quote.terms) throw new Error("There are no terms to accept (the request was not approved).");
    const terms = termsFromWire(quote.terms);

    // Check the owner limits and the contents of the terms
    if (!sameAddr(terms.buyer, this.address)) throw new Error("The buyer in the terms is not this agent.");
    if (!sameAddr(terms.creditor, seller.info.address)) throw new Error("The creditor in the terms is not this seller.");
    if (terms.amount !== BigInt(quote.priceRaw)) throw new Error("The amount in the terms differs from the product price.");
    if (terms.amount > this.cfg.limits.maxCreditRaw) {
      throw new Error(`Over the owner limit: credit ${formatUsdc(terms.amount)} USDC > ${formatUsdc(this.cfg.limits.maxCreditRaw)} USDC`);
    }
    const guaranteed = !sameAddr(terms.guarantor, ZERO_ADDRESS);
    if (guaranteed && (!guarantor || !sameAddr(guarantor.address, terms.guarantor))) {
      throw new Error("The guarantor in the terms differs from the guarantor that was requested.");
    }

    const buyerSig = await this.ledger.signTerms(this.cfg.account, terms);
    this.log(this.actor, "buyer.sign_terms", `Signed the IOU terms: ${formatUsdc(terms.amount)} USDC, ${terms.termDays}-day term`, { terms: quote.terms });

    let guarantorSig: Hex | undefined;
    if (guaranteed) {
      this.log(this.actor, "buyer.ask_guarantee", `Asking ${short(terms.guarantor)} to sign the guarantee`, { guarantor: terms.guarantor });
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
      receipts: this.heldReceipts(),
    });
    this.log(this.actor, "buyer.credit_opened", `IOU #${credit.iouId} opened. Product received: ${credit.delivery.title}`, {
      iou_id: credit.iouId,
      due_at: credit.dueAt,
      delivery: credit.delivery,
    });
    return credit;
  }

  // ---------------------------------------------------------------- HSP payments

  /** Buys with a prepayment */
  async prepay(seller: SellerRef, productId: string): Promise<SettleResult> {
    return this.pay(seller, "prepaid", { productId });
  }

  /** Repays an IOU */
  async repay(seller: SellerRef, iouId: string | bigint): Promise<SettleResult> {
    return this.pay(seller, "repayment", { iouId: iouId.toString() });
  }

  private async pay(seller: SellerRef, kind: OrderKind, extra: { productId?: string; iouId?: string }): Promise<SettleResult> {
    return this.finishPayment(await this.startPayment(seller, kind, extra));
  }

  /** Takes a prepayment only as far as submission. Finality is awaited with finishPayment() (used to wait for several payments together). */
  startPrepay(seller: SellerRef, productId: string): Promise<PendingPayment> {
    return this.startPayment(seller, "prepaid", { productId });
  }

  /** Gets an order, then signs and submits it after human approval */
  private async startPayment(seller: SellerRef, kind: OrderKind, extra: { productId?: string; iouId?: string }): Promise<PendingPayment> {
    const label = PAY_LABEL[kind];
    for (let attempt = 1; ; attempt++) {
      const order = await post<OrderResponse>(`${seller.url}/orders`, { kind, payer: this.address, ...extra });
      const amount = BigInt(order.amountRaw);
      if (amount > this.cfg.limits.maxPaymentRaw) {
        throw new Error(`Over the owner limit: payment ${formatUsdc(amount)} USDC > ${formatUsdc(this.cfg.limits.maxPaymentRaw)} USDC`);
      }
      this.log(this.actor, "buyer.pay_start", `Starting a ${label} of ${formatUsdc(amount)} USDC to the ${seller.info.name} seller (flow_id ${order.flowId})`, {
        kind,
        seller: seller.info.name,
        flow_id: order.flowId,
        amount_raw: amount,
        hsp: this.hsp.mode,
        // Used to resume this payment when a run ends partway (scripts/lib/recover.ts)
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
          expectedMerchantName: seller.info.merchantName,
          approve: this.approve,
          log: this.log,
          actor: this.actor,
        });
      } catch (e) {
        // Approval came late and the order is close to its expiry. Nothing was submitted, so get a new order once.
        if (!(e instanceof OrderStale) || attempt >= 2) throw e;
        this.log(this.actor, "buyer.order_stale", `The order expiry (${e.expiresAt}) came close while waiting for approval. Not submitting; getting a new order`, {
          flow_id: order.flowId,
          expires_at: e.expiresAt,
        });
        continue;
      }
      return { seller, kind, label, flowId: order.flowId };
    }
  }

  /** Resumes waiting for finality of a payment already submitted in an earlier run. Does not pay again */
  resumePayment(seller: SellerRef, kind: OrderKind, flowId: string): Promise<SettleResult> {
    return this.finishPayment({ seller, kind, label: PAY_LABEL[kind], flowId });
  }

  /** The seller confirms finality itself. Asks again until the payment is finalized and recorded on the ledger. */
  async finishPayment(p: PendingPayment): Promise<SettleResult> {
    let failures = 0;
    for (;;) {
      let res: SettleResult;
      try {
        res = await post<SettleResult>(`${p.seller.url}/settle`, { flowId: p.flowId, waitMs: 30_000 });
        failures = 0;
      } catch (e) {
        // The payment is already submitted. It may be a temporary error on the seller side, so ask again a few times.
        if (++failures >= 3) throw e;
        this.log(this.actor, "buyer.settle_retry", `Confirmation by the ${p.seller.info.name} seller failed (${(e as Error).message.split("\n")[0]}). Asking again (${failures}/3)`, {
          flow_id: p.flowId,
          error: (e as Error).message,
        });
        await new Promise((r) => setTimeout(r, this.hsp.mode === "live" ? 10_000 : 50));
        continue;
      }
      if (res.done) {
        // The payment is finalized and on the ledger. Its receipt is kept to prove this payment to other sellers.
        this.receipts.add(receiptOf(this.hsp.mode, p.flowId));
        this.log(
          this.actor,
          "buyer.pay_done",
          `Completed the ${p.label} to the ${p.seller.info.name} seller` + (res.delivery ? `. Product received: ${res.delivery.title}` : ""),
          { kind: p.kind, flow_id: p.flowId, payment_ref: res.paymentRef, ledger_tx: res.txHash },
        );
        return res;
      }
    }
  }

  // ---------------------------------------------------------------- Guarantee (incoming)

  /** Receives a guarantee request. Checks the owner limits and signs after the owner approves. */
  async handleGuaranteeRequest(req: { terms: TermsWire; sellerName?: string }): Promise<{ guarantorSig: Hex }> {
    const terms = termsFromWire(req.terms);
    const lim = this.cfg.limits;
    const refuse = (why: string) => {
      this.log(this.actor, "guarantor.refuse", `Guarantee refused: ${why}`, { terms: req.terms });
      return new Error(`Guarantee refused: ${why}`);
    };
    if (!sameAddr(terms.guarantor, this.address)) throw refuse("the guarantor in the terms is not this agent");
    if (!lim.guaranteeFor.includes(terms.buyer.toLowerCase())) throw refuse("the buyer is not one the owner allows");
    if (terms.amount > lim.maxGuaranteeRaw) {
      throw refuse(`over the owner limit (${formatUsdc(terms.amount)} > ${formatUsdc(lim.maxGuaranteeRaw)} USDC)`);
    }

    const ok = await this.approve(`[Owner of ${this.cfg.name}] Sign guarantee`, {
      "Guaranteed party (buyer)": terms.buyer,
      "Seller (creditor)": `${req.sellerName ?? ""} ${terms.creditor}`.trim(),
      Amount: `${formatUsdc(terms.amount)} USDC`,
      Term: `${terms.termDays} day${terms.termDays === 1n ? "" : "s"}`,
      Warning: "If the buyer defaults, this agent must pay this amount instead and its credit score drops by 80 points",
    });
    if (!ok) throw refuse("the owner did not approve");

    const guarantorSig = await this.ledger.signTerms(this.cfg.account, terms);
    this.log(this.actor, "guarantor.sign", `Guaranteed the ${formatUsdc(terms.amount)} USDC IOU of ${short(terms.buyer)} (signed after owner approval)`, {
      buyer: terms.buyer,
      creditor: terms.creditor,
      amount_raw: terms.amount,
    });
    return { guarantorSig };
  }

  /** Receives a guarantor payment claim. Verifies it against the ledger, then pays in the background. whenIdle() waits for it to finish. */
  async handleClaim(req: { iouId: string; sellerUrl: string; sellerAddress: string }): Promise<{ accepted: boolean }> {
    const iou = await this.ledger.getIOU(BigInt(req.iouId));
    const refuse = (why: string) => {
      this.log(this.actor, "guarantor.claim_refused", `Guarantor payment claim refused: ${why}`, { iou_id: req.iouId });
      return new Error(`Guarantor payment claim refused: ${why}`);
    };
    if (iou.status !== "GuarantorDue") throw refuse(`the ledger status is not awaiting guarantor payment (${iou.status})`);
    if (!sameAddr(iou.guarantor, this.address)) throw refuse("not the guarantor of this IOU");
    if (!sameAddr(iou.creditor, req.sellerAddress)) throw refuse("the claiming seller is not the creditor of this IOU");

    this.log(this.actor, "guarantor.claim_received", `Received the guarantor payment claim for IOU #${iou.id}. Default and guarantee verified on the ledger. Proceeding with the guarantor payment of ${formatUsdc(iou.amount)} USDC`, {
      iou_id: iou.id,
      buyer: iou.buyer,
      amount_raw: iou.amount,
      guarantor_due_at: iou.guarantorDueAt,
    });

    const task = (async () => {
      const seller = await this.discover(req.sellerUrl);
      if (!sameAddr(seller.info.address, iou.creditor)) throw refuse("seller address mismatch");
      return this.pay(seller, "guarantor_payment", { iouId: req.iouId });
    })();
    const tracked = task
      .catch((e) => {
        const why = e instanceof ApprovalDenied ? "the owner did not approve" : (e as Error).message;
        this.log(this.actor, "guarantor.payment_failed", `Guarantor payment failed: ${why}`, { iou_id: req.iouId });
        this.lastBackgroundError = e as Error;
      })
      .finally(() => this.background.delete(tracked));
    this.background.add(tracked);
    return { accepted: true };
  }

  lastBackgroundError?: Error;

  /** Waits until every payment running in the background has finished */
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
        "GET /receipts": async () => ({ address: this.address, receipts: this.heldReceipts() }),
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
