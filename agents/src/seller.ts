/**
 * Seller agent (HTTP server).
 *
 * Conservative and Aggressive run the same code with different settings.
 * - Takes a buyer agent's request, reads the ledger, decides with policy.ts and returns the conditions.
 * - For prepayment, repayment and guarantor payment, creates an HSP order, confirms payment finality itself, then records it on the ledger.
 * - For credit, takes the signature of the buyer (and the guarantor), calls openIOU and delivers the product first.
 * - Once the due date passes, calls markDefault and, if there is a guarantor, claims the guarantor payment from the guarantor agent.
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
  resultReport,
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
import { get, post, serve, type Served } from "./http.js";
import { IOU_STATUS_LABEL, ZERO_ADDRESS, sameAddr, termsFromWire, termsToWire, type Ledger, type LedgerWriter, type PaymentRecord, type TermsWire } from "./ledger.js";
import { explain, type Explanation } from "./llm.js";
import type { LogFn } from "./log.js";
import { GUARANTEED_TERM_DAYS, assess, computeScore, formatUsdc, type Applicant, type Decision, type SellerPolicy, type Stats } from "./policy.js";
import { ProofVerifier, guaranteedRepayments, provenStats, type GuaranteeInput, type PairInput, type PaymentLookup } from "./proofs.js";

export interface Product {
  id: string;
  title: string;
  priceRaw: bigint;
}

export interface SellerConfig {
  policy: SellerPolicy;
  account: LocalAccount;
  /** Creditors whose records this seller trusts. Score bonuses count only records from this list */
  trusted: Address[];
  products: Product[];
  /** HSP merchant_name. The same value is used to create and to query orders */
  merchantName: string;
  /** Guarantor address (lowercase) -> that agent's inbox address (URL). Used to claim guarantor payment */
  directory?: Record<string, string>;
  /**
   * Fallback: how to confirm finality when HSP's query_payment returns a query error after block inclusion.
   * When not given (default), only payment-finalized from query_payment is accepted.
   */
  finalityFallback?: {
    /** Confirms payment-finalized through the HSP gateway's payment status API */
    gateway?: boolean;
    /** Confirms directly on the payment chain */
    chainVerifier?: ChainVerifier;
    /** For tests: swaps in a different gateway fetch function */
    gatewayFetcher?: GatewayPaymentFetcher;
  };
  /**
   * Payment proofs (proofs.ts). When given, a payment record written by another trusted creditor counts toward the
   * bonus and the credit limit only after it is checked against HSP's own record of that payment.
   * When not given, the contract's stats are used as they are.
   */
  proofs?: { lookup: PaymentLookup };
}

/** What the proof checks did to one applicant's stats */
export interface ProofSummary {
  /** Stats and score the assessment uses */
  stats: Stats;
  score: number;
  /** The contract's own values, before any record was left out */
  contractStats: Stats;
  contractScore: number;
  /** Records by other trusted creditors: how many there are and how many passed */
  checked: number;
  verified: number;
  excluded: Array<{ creditor: Address; kind: string; amount_raw: bigint; payment_ref: Hex; tx: Hex; reason: string }>;
  /** Set when the ledger's events could not be read. Then no record of another creditor counts */
  unavailable?: string;
}

type Assessed = Applicant & { proofs?: ProofSummary };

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
  /** Only when approved (or approved with a guarantee). The buyer and the guarantor sign these terms */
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
  /** Payment network and token (per HSP get_chain_config) */
  network: string;
  token: string;
  tokenSymbol: string;
  protocol: string;
  /** Order expiry (ISO time) */
  expiresAt?: string;
}

/** Shape of an order created in an earlier run when it is handed back */
export interface RestoredOrder {
  kind: OrderKind;
  order: Order;
  payer: Address;
  productId?: string;
  iouId?: bigint;
  /** Last status seen through query_payment in the earlier run */
  waitState?: WaitState;
}

export interface SettleResult {
  done: boolean;
  status: string;
  /** Ledger record transaction */
  txHash?: string;
  paymentRef?: string;
  delivery?: Delivery;
  /** What confirmed finality (hsp = payment-finalized from query_payment) */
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

/** How long a terms signature stays valid. Generous, because a guarantee needs human approval */
const SIG_VALID_SECONDS = 3600n;

export class SellerAgent {
  readonly actor: string;
  readonly writer: LedgerWriter;
  private orders = new Map<string, OrderRecord>();
  private server?: Served;
  private verifier?: ProofVerifier;
  url = "";

  constructor(
    readonly cfg: SellerConfig,
    readonly ledger: Ledger,
    readonly hsp: HspClient,
    readonly log: LogFn,
  ) {
    this.actor = `Seller:${cfg.policy.name}`;
    this.writer = ledger.as(cfg.account);
    if (cfg.proofs) this.verifier = new ProofVerifier(hsp.mode, cfg.proofs.lookup);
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
    if (!p) throw new Error(`Unknown product: ${id}`);
    return p;
  }

  private deliver(p: Product): Delivery {
    return {
      productId: p.id,
      title: p.title,
      content: `[${this.name} seller] ${p.title} body (fixed text for the demo)`,
    };
  }

  /**
   * Reads the applicant's stats and seller-view score from the ledger. With payment proofs on, records by other
   * trusted creditors count only after they are checked against HSP, and the score is computed from what is left.
   */
  private async applicant(agent: Address): Promise<Assessed> {
    const [stats, score] = await Promise.all([
      this.ledger.statsOf(agent, this.cfg.trusted),
      this.ledger.scoreOf(agent, this.cfg.trusted),
    ]);
    if (!this.verifier) return { stats, score };
    const proofs = await this.prove(agent, stats, score);
    return { stats: proofs.stats, score: proofs.score, proofs };
  }

  /** Asks an agent's inbox for the receipts it holds, when the inbox is known. A receipt is only the text behind a paymentRef */
  private async collectReceipts(agent: Address): Promise<void> {
    const inbox = this.cfg.directory?.[agent.toLowerCase()];
    if (!inbox || !this.verifier) return;
    try {
      this.verifier.addReceipts((await get<{ receipts?: unknown[] }>(`${inbox}/receipts`)).receipts);
    } catch {
      /* Without receipts the records simply stay unproven */
    }
  }

  private async prove(agent: Address, contractStats: Stats, contractScore: number): Promise<ProofSummary> {
    const verifier = this.verifier!;
    const others = this.cfg.trusted.filter((c, i, all) => !sameAddr(c, this.address) && all.findIndex((x) => sameAddr(x, c)) === i);
    await this.collectReceipts(agent);

    let records: PaymentRecord[] = [];
    let unavailable: string | undefined;
    try {
      records = await this.ledger.paymentRecords();
    } catch (e) {
      // Fail closed: when the records cannot be read, nothing written by another creditor is counted
      unavailable = (e as Error).message.split("\n")[0];
    }

    const pairs: PairInput[] = [];
    const excluded: ProofSummary["excluded"] = [];
    let checked = 0;
    let verified = 0;
    for (const creditor of others) {
      const pair = await this.ledger.statsOf(agent, [creditor]);
      if (pair.paidCount === 0) continue;
      const checks = [];
      for (const r of records.filter((x) => sameAddr(x.buyer, agent) && sameAddr(x.creditor, creditor))) {
        const c = await verifier.check(r);
        checks.push(c);
        checked++;
        if (c.ok) verified++;
        else excluded.push({ creditor, kind: r.kind, amount_raw: r.amountRaw, payment_ref: r.paymentRef, tx: r.tx, reason: c.reason ?? "not verified" });
      }
      pairs.push({ creditor, contract: pair, checks });
    }

    // Guarantee successes: the borrower's on-time repayment has to be proven too. The borrower holds that receipt.
    const guarantees: GuaranteeInput[] = [];
    for (const r of guaranteedRepayments(records, agent, this.cfg.trusted)) {
      const own = sameAddr(r.creditor, this.address);
      if (!own) await this.collectReceipts(r.buyer);
      guarantees.push({ record: r, proven: own || (await verifier.check(r)).ok });
    }

    const stats = provenStats(contractStats, pairs, guarantees);
    return { stats, score: computeScore(stats), contractStats, contractScore, checked, verified, excluded, unavailable };
  }

  /** Assessment. Every decision is made by policy.ts (code). */
  private async judge(buyer: Address, amount: bigint, guarantor?: Address) {
    const buyerApp = await this.applicant(buyer);
    const guarantorApp = guarantor && !sameAddr(guarantor, ZERO_ADDRESS) ? await this.applicant(guarantor) : undefined;
    const decision = assess(this.cfg.policy, buyerApp, amount, guarantorApp);
    return { decision, buyerApp, guarantorApp };
  }

  /** Logs what the proof checks did, when there was something to check or something was left out */
  private logProofs(who: string, agent: Address, p: ProofSummary | undefined): void {
    if (!p) return;
    const changed = p.score !== p.contractScore || p.stats.paidTotal !== p.contractStats.paidTotal || p.stats.guaranteeSuccess !== p.contractStats.guaranteeSuccess;
    if (p.checked === 0 && !changed && !p.unavailable) return;
    const left = p.excluded.length;
    const text =
      `Payment proofs for ${who} ${short(agent)}: ${p.verified} of ${p.checked} record${p.checked === 1 ? "" : "s"} by other trusted creditors verified against HSP` +
      (left ? `; ${left} left out of the bonus and the credit limit (${p.excluded[0]!.reason}${left > 1 ? ", …" : ""})` : "") +
      (p.unavailable ? `; the ledger's records could not be read (${p.unavailable}), so none of them counts` : "") +
      (changed
        ? `. Score ${p.contractScore} → ${p.score}, total paid ${formatUsdc(p.contractStats.paidTotal)} → ${formatUsdc(p.stats.paidTotal)} USDC` +
          (p.stats.guaranteeSuccess !== p.contractStats.guaranteeSuccess ? `, guarantee successes ${p.contractStats.guaranteeSuccess} → ${p.stats.guaranteeSuccess}` : "")
        : "");
    this.log(this.actor, "seller.proofs", text, {
      agent,
      role: who,
      hsp: this.hsp.mode,
      checked: p.checked,
      verified: p.verified,
      excluded: p.excluded,
      unavailable: p.unavailable ?? null,
      score_contract: p.contractScore,
      score_used: p.score,
      paid_total_contract: p.contractStats.paidTotal,
      paid_total_used: p.stats.paidTotal,
      guarantee_success_contract: p.contractStats.guaranteeSuccess,
      guarantee_success_used: p.stats.guaranteeSuccess,
    });
  }

  // ---------------------------------------------------------------- Pay-later requests

  async quote(req: { buyer: string; productId: string; guarantor?: string; receipts?: string[] }): Promise<QuoteResponse> {
    const product = this.product(req.productId);
    const buyer = req.buyer as Address;
    const guarantor = req.guarantor ? (req.guarantor as Address) : undefined;
    this.verifier?.addReceipts(req.receipts);
    const { decision, buyerApp, guarantorApp } = await this.judge(buyer, product.priceRaw, guarantor);
    const scoreAll = await this.ledger.scoreAll(buyer);
    this.logProofs("buyer", buyer, buyerApp.proofs);
    if (guarantor) this.logProofs("guarantor", guarantor, guarantorApp?.proofs);

    this.log(
      this.actor,
      "seller.assess",
      `Assessing the pay-later request from ${short(buyer)} for ${product.title} (${formatUsdc(product.priceRaw)} USDC): seller-view score ${buyerApp.score}, all-records score ${scoreAll}` +
        (guarantorApp ? `, guarantor ${short(guarantor!)} score ${guarantorApp.score}` : ""),
      {
        buyer,
        product: product.id,
        price_raw: product.priceRaw,
        score_seller_view: buyerApp.score,
        score_all_records: scoreAll,
        // The contract's seller-view score, before payment proofs. Equal to score_seller_view when every record was proven
        score_seller_view_contract: buyerApp.proofs?.contractScore ?? buyerApp.score,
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

  /** Takes the signed terms, opens the IOU and delivers the product first. Assesses again here (the earlier quote is not trusted). */
  async openCredit(req: { productId: string; terms: TermsWire; buyerSig: string; guarantorSig?: string; receipts?: string[] }): Promise<CreditResponse> {
    const product = this.product(req.productId);
    const terms = termsFromWire(req.terms);
    this.verifier?.addReceipts(req.receipts);
    if (!sameAddr(terms.creditor, this.address)) throw new Error("These terms are not made out to this seller.");
    if (terms.amount !== product.priceRaw) throw new Error("The amount in the terms differs from the product price.");

    const guaranteed = !sameAddr(terms.guarantor, ZERO_ADDRESS);
    const { decision } = await this.judge(terms.buyer, terms.amount, guaranteed ? terms.guarantor : undefined);
    const ok =
      (decision.kind === "approve" && !guaranteed && terms.termDays === BigInt(decision.termDays)) ||
      (decision.kind === "guarantee_approve" && guaranteed && terms.termDays === BigInt(GUARANTEED_TERM_DAYS));
    if (!ok) {
      this.log(this.actor, "seller.credit_refused", `Refused to open the IOU: reassessment result ${decision.kind}`, { decision, terms });
      throw new Error(`Cannot open the IOU (reassessment result: ${decision.kind}).`);
    }

    const { hash, iouId } = await this.writer.openIOU(terms, req.buyerSig as Hex, (req.guarantorSig ?? "0x") as Hex);
    const iou = await this.ledger.getIOU(iouId);
    this.log(
      this.actor,
      "ledger.openIOU",
      `IOU #${iouId} opened: ${formatUsdc(terms.amount)} USDC to ${short(terms.buyer)}, ${terms.termDays}-day term` +
        (guaranteed ? `, guarantor ${short(terms.guarantor)}` : "") +
        `. Product delivered first`,
      { iou_id: iouId, buyer: terms.buyer, guarantor: guaranteed ? terms.guarantor : null, amount_raw: terms.amount, due_at: iou.dueAt, tx: hash },
    );
    return { iouId: iouId.toString(), dueAt: iou.dueAt.toString(), txHash: hash, delivery: this.deliver(product) };
  }

  // ---------------------------------------------------------------- HSP payments

  /** Creates an HSP order for a prepayment, repayment or guarantor payment */
  async createPaymentOrder(req: { kind: OrderKind; payer: string; productId?: string; iouId?: string }): Promise<OrderResponse> {
    const payer = req.payer as Address;
    let amountRaw: bigint;
    let description: string;
    const rec: Partial<OrderRecord> = { kind: req.kind, payer };

    if (req.kind === "prepaid") {
      const product = this.product(req.productId ?? "");
      amountRaw = product.priceRaw;
      rec.productId = product.id;
      description = `Prepayment: ${product.title}`;
    } else {
      const iou = await this.ledger.getIOU(BigInt(req.iouId ?? "0"));
      if (!sameAddr(iou.creditor, this.address)) throw new Error("This IOU does not belong to this seller.");
      if (req.kind === "repayment") {
        if (iou.status !== "Open") throw new Error(`The IOU cannot be repaid in this status: ${IOU_STATUS_LABEL[iou.status]}`);
        if (!sameAddr(iou.buyer, payer)) throw new Error("The payer is not the buyer of this IOU.");
        description = `Repayment of IOU #${iou.id}`;
      } else {
        if (iou.status !== "GuarantorDue") throw new Error(`A guarantor payment cannot be made in this status: ${IOU_STATUS_LABEL[iou.status]}`);
        if (!sameAddr(iou.guarantor, payer)) throw new Error("The payer is not the guarantor of this IOU.");
        description = `Guarantor payment for IOU #${iou.id}`;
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
   * Takes back an order this seller created in an earlier run (process). Order records live only in memory, so
   * they are lost if the process ends after the payment is submitted. After the handover, settle() confirms finality and records on the ledger as usual.
   */
  restoreOrder(r: RestoredOrder): void {
    const { order } = r;
    if (!sameAddr(order.payTo, this.address)) throw new Error(`Not this seller's order: pay-to address ${order.payTo}`);
    if (order.merchantName !== this.cfg.merchantName) throw new Error(`The merchant name differs: ${order.merchantName}`);
    if (order.mode !== this.hsp.mode) throw new Error(`The HSP mode differs: the order is ${order.mode}, the current mode is ${this.hsp.mode}`);
    if (this.orders.has(order.flowId)) throw new Error(`This order is already held: ${order.flowId}`);
    if (r.kind === "prepaid") {
      const product = this.product(r.productId ?? "");
      if (product.priceRaw !== order.amountRaw) throw new Error(`The order amount differs from the product price: ${order.amountRaw} / ${product.priceRaw}`);
    } else if (r.iouId === undefined) {
      throw new Error("Repayment and guarantor payment orders need an IOU number.");
    }
    this.orders.set(order.flowId, { kind: r.kind, order, payer: r.payer, productId: r.productId, iouId: r.iouId, waitState: r.waitState });
  }

  /**
   * The seller confirms payment finality itself and records it on the ledger.
   * Returns done: false if the payment is not finalized within waitMs. The buyer side can call again.
   */
  async settle(req: { flowId: string; waitMs?: number }): Promise<SettleResult> {
    const rec = this.orders.get(req.flowId);
    if (!rec) throw new Error(`Not an order created by this seller: ${req.flowId}`);
    if (rec.result?.done) return rec.result;
    if (rec.settling) return rec.settling;
    rec.settling = this.doSettle(rec, req.waitMs ?? 30_000).finally(() => {
      rec.settling = undefined;
    });
    return rec.settling;
  }

  /** The fallback to use for this order. undefined when not configured (default: only query_payment is accepted) */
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
        // The buyer side calls /settle several times. Carries over the status seen in the earlier calls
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
        this.log(this.actor, "hsp.payment_failed", `[HSP ${this.hsp.mode}] Payment failed (${e.status}${e.reason ? `: ${e.reason}` : ""}). Not recorded on the ledger`, {
          hsp: this.hsp.mode,
          flow_id: order.flowId,
          status: e.status,
          status_reason: e.reason ?? null,
        });
      }
      throw e;
    }

    // Checks from the response that the finalized payment belongs to this order (merchant name, pay-to and payer addresses, token, amount)
    const settled = verifySettlement(fin.response, { order, payer: rec.payer });

    // Logs what confirmed finality, kept distinct per source
    const how: Record<string, string> = {
      hsp: "Payment finality confirmed",
      "hsp-gateway": `query_payment confirmed up to ${fin.mcp?.lastStatus}; finality confirmed by the HSP gateway's payment status (payment-finalized)`,
      onchain: `query_payment confirmed up to ${fin.mcp?.lastStatus}; finality confirmed directly on the chain (block ${fin.onchain?.blockNumber})`,
      "hsp-gateway+onchain": `query_payment confirmed up to ${fin.mcp?.lastStatus}; finality confirmed by the HSP gateway's payment status (payment-finalized) and on the chain (block ${fin.onchain?.blockNumber})`,
    };
    const confirmed = how[fin.finalitySource]!;
    const tag = `[HSP ${this.hsp.mode}]`;

    // The HSP guide's result report: actual values only, status and team attribution reported separately.
    const report = resultReport({
      status: fin.finalitySource === "hsp" ? fin.status : `${fin.status} (source: ${fin.finalitySource}; query_payment last reported ${fin.mcp?.lastStatus})`,
      merchantName: this.cfg.merchantName,
      response: fin.response,
      // HSP's recorded pay amount in raw token units. It equals the amount the payer authorized (token_total_raw).
      tokenTotalRaw: settled.paidRaw,
    });
    this.log(
      this.actor,
      "hsp.result",
      `${tag} HSP result: ${report["Payment status"]}; team ${report["Hackathon team"]} (attribution verified: ${report["Team attribution verified"]}); ` +
        `network ${report.Network}; transaction ${report["Transaction hash"]}`,
      { hsp: this.hsp.mode, flow_id: order.flowId, payment_request_id: order.paymentRequestId, report },
    );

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
      merchant_name: this.cfg.merchantName,
      attribution_verified: settled.attributionVerified ?? null,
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
        `${tag} ${confirmed}. Prepayment of ${formatUsdc(order.amountRaw)} USDC recorded (${short(rec.payer)}), product delivered. Raw paymentRef ${fin.ref.raw}`,
        { ...base, buyer: rec.payer, tx: txHash },
      );
    } else if (rec.kind === "repayment") {
      txHash = await this.writer.recordRepayment(rec.iouId!, fin.ref.hash);
      const iou = await this.ledger.getIOU(rec.iouId!);
      this.log(
        this.actor,
        "ledger.recordRepayment",
        `${tag} ${confirmed}. Repayment of IOU #${rec.iouId} recorded (${formatUsdc(order.amountRaw)} USDC). Raw paymentRef ${fin.ref.raw}`,
        { ...base, iou_id: rec.iouId, status: iou.status, tx: txHash },
      );
    } else {
      txHash = await this.writer.recordGuarantorPayment(rec.iouId!, fin.ref.hash);
      this.log(
        this.actor,
        "ledger.recordGuarantorPayment",
        `${tag} ${confirmed}. Guarantor payment for IOU #${rec.iouId} recorded (${formatUsdc(order.amountRaw)} USDC). Raw paymentRef ${fin.ref.raw}`,
        { ...base, iou_id: rec.iouId, guarantor: rec.payer, tx: txHash },
      );
    }

    rec.result = { done: true, status: fin.status, txHash, paymentRef: fin.ref.raw, delivery, finalitySource: fin.finalitySource };
    return rec.result;
  }

  // ---------------------------------------------------------------- Due dates

  /**
   * Marks this seller's IOUs that are past the due date and the grace period as defaulted and, if there is a guarantor, claims the guarantor payment.
   * A guarantor who also misses the guarantor payment due date is marked as defaulted.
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
          `IOU #${iou.id} marked as defaulted: ${short(iou.buyer)} did not repay within the term and the grace period` +
            (guaranteed ? `. The debt passes to guarantor ${short(iou.guarantor)}` : ""),
          { iou_id: iou.id, buyer: iou.buyer, guarantor: guaranteed ? iou.guarantor : null, amount_raw: iou.amount, tx },
        );
        if (guaranteed) {
          const inbox = this.cfg.directory?.[iou.guarantor.toLowerCase()];
          if (!inbox) {
            this.log(this.actor, "seller.claim_undeliverable", `Could not claim: the inbox address of guarantor ${short(iou.guarantor)} is not known`, { iou_id: iou.id });
            continue;
          }
          this.log(this.actor, "seller.claim", `Claiming the guarantor payment of ${formatUsdc(iou.amount)} USDC for IOU #${iou.id} from guarantor ${short(iou.guarantor)}`, {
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
        this.log(this.actor, "ledger.markGuarantorDefault", `IOU #${iou.id}: guarantor ${short(iou.guarantor)} missed the guarantor payment due date and is marked as defaulted`, {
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
    this.log(this.actor, "seller.listen", `Listening on ${this.url} (HSP ${this.hsp.mode === "live" ? "live" : "mock"} run)`, {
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
