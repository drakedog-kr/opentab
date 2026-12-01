/**
 * Seller assessment rules. Pure functions only.
 * Approval, credit limit and term are all computed here. The LLM only puts this result into words.
 * The reference is assess() in reference/credit_sim.py.
 *
 * Amounts are USDC integers with 6 decimals (bigint). 1 USDC = 1_000_000n.
 */

export const USDC = 1_000_000n;
export const MIN_AMOUNT = 1_000_000n;
export const PER_CREDITOR_CAP = 3;
export const GUARANTEED_TERM_DAYS = 1;

/** The value returned by the contract's statsOf(). Bonus items cover trusted creditors only; penalties and the balance cover all records. */
export interface Stats {
  qualifiedCount: number;
  creditorCount: number;
  paidTotal: bigint;
  paidCount: number;
  guaranteeSuccess: number;
  late: number;
  guarantorPaid: number;
  defaults: number;
  outstanding: bigint;
}

export type LimitRule = "avg2x" | "cumulative";

export interface SellerPolicy {
  name: string;
  minScore: number;
  needNoLate: boolean;
  limitRule: LimitRule;
  termDays: number;
}

export const CONSERVATIVE: SellerPolicy = {
  name: "Conservative",
  minScore: 650,
  needNoLate: true,
  limitRule: "avg2x",
  termDays: 3,
};

export const AGGRESSIVE: SellerPolicy = {
  name: "Aggressive",
  minScore: 600,
  needNoLate: false,
  limitRule: "cumulative",
  termDays: 7,
};

export type Decision =
  | {
      kind: "approve";
      amount: bigint;
      score: number;
      limit: bigint;
      available: bigint;
      termDays: number;
    }
  | {
      /** Qualifies, but the request exceeds the credit limit. Offers only up to offered. If offered is 0, prepayment only. */
      kind: "reduced";
      offered: bigint;
      requested: bigint;
      score: number;
      limit: bigint;
      outstanding: bigint;
      termDays: number;
    }
  | { kind: "reject_default"; score: number; defaults: number }
  | {
      kind: "reject_score";
      score: number;
      minScore: number;
      /** true when the score passes but the extra condition (0 late repayments) fails */
      failedNoLate: boolean;
    }
  | {
      kind: "guarantee_approve";
      amount: bigint;
      score: number;
      guarantorScore: number;
      guarantorLimit: bigint;
      guarantorCap: bigint;
      guarantorAvailable: bigint;
      termDays: number;
    }
  | {
      kind: "guarantee_reject";
      score: number;
      guarantorScore: number;
      guarantorEligible: boolean;
      guarantorAvailable: bigint;
      requested: bigint;
    };

/** Same calculation as the contract's _score(). Used to verify without a chain. */
export function computeScore(s: Stats): number {
  let plus = 400;
  plus += Math.min(300, 50 * s.qualifiedCount);
  plus += Math.min(150, 50 * s.creditorCount);
  plus += Math.min(150, 30 * s.guaranteeSuccess);
  let minus = 60 * s.late + 80 * s.guarantorPaid + 300 * s.defaults;
  if (2n * s.outstanding > s.paidTotal) minus += 50;
  return Math.max(0, Math.min(1000, plus - minus));
}

/** Credit limit. Conservative: twice the average payment. Aggressive: total paid. */
export function creditLimit(policy: SellerPolicy, s: Stats): bigint {
  if (policy.limitRule === "cumulative") return s.paidTotal;
  if (s.paidCount === 0) return 0n;
  return (2n * s.paidTotal) / BigInt(s.paidCount);
}

/** Whether the minimum score and the extra condition are met (default history is checked separately). */
export function meetsBar(policy: SellerPolicy, s: Stats, score: number): boolean {
  return score >= policy.minScore && !(policy.needNoLate && s.late > 0);
}

export interface Applicant {
  stats: Stats;
  /** Score computed over the seller's trusted creditor list (contract scoreOf) */
  score: number;
}

const max0 = (x: bigint) => (x > 0n ? x : 0n);
const minBig = (a: bigint, b: bigint) => (a < b ? a : b);

export function assess(
  policy: SellerPolicy,
  buyer: Applicant,
  request: bigint,
  guarantor?: Applicant,
): Decision {
  const { stats, score } = buyer;

  // With a default on record, prepayment only. A guarantee is not accepted either.
  if (stats.defaults > 0) {
    return { kind: "reject_default", score, defaults: stats.defaults };
  }

  if (meetsBar(policy, stats, score)) {
    const limit = creditLimit(policy, stats);
    const available = limit - stats.outstanding;
    if (request <= available) {
      return { kind: "approve", amount: request, score, limit, available, termDays: policy.termDays };
    }
    return {
      kind: "reduced",
      offered: max0(available),
      requested: request,
      score,
      limit,
      outstanding: stats.outstanding,
      termDays: policy.termDays,
    };
  }

  if (guarantor) {
    const g = guarantor.stats;
    const guarantorEligible = g.defaults === 0 && meetsBar(policy, g, guarantor.score);
    const guarantorLimit = creditLimit(policy, g);
    const guarantorCap = guarantorLimit / 2n; // 50% of the guarantor's credit limit
    const guarantorAvailable = max0(minBig(guarantorCap, guarantorLimit - g.outstanding));
    if (guarantorEligible && request <= guarantorAvailable) {
      return {
        kind: "guarantee_approve",
        amount: request,
        score,
        guarantorScore: guarantor.score,
        guarantorLimit,
        guarantorCap,
        guarantorAvailable,
        termDays: GUARANTEED_TERM_DAYS,
      };
    }
    return {
      kind: "guarantee_reject",
      score,
      guarantorScore: guarantor.score,
      guarantorEligible,
      guarantorAvailable,
      requested: request,
    };
  }

  return {
    kind: "reject_score",
    score,
    minScore: policy.minScore,
    failedNoLate: score >= policy.minScore,
  };
}

/** Turns a 6-decimal integer into a string such as "2", "0.5", "1.25". */
export function formatUsdc(raw: bigint): string {
  const neg = raw < 0n;
  const v = neg ? -raw : raw;
  const whole = v / USDC;
  const frac = (v % USDC).toString().padStart(6, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole}${frac ? "." + frac : ""}`;
}

/** The decision as one human-readable line. It is the fixed sentence used without an LLM, and the log sentence. */
export function describeDecision(policy: SellerPolicy, d: Decision): string {
  const u = formatUsdc;
  switch (d.kind) {
    case "approve":
      return `Approved: ${u(d.amount)} USDC on credit, ${d.termDays}-day term (score ${d.score}, credit limit ${u(d.limit)} USDC, available ${u(d.available)} USDC)`;
    case "reduced":
      return d.offered > 0n
        ? `Reduced offer: up to ${u(d.offered)} USDC on credit out of the ${u(d.requested)} USDC requested, ${d.termDays}-day term (score ${d.score}, credit limit ${u(d.limit)} USDC, outstanding ${u(d.outstanding)} USDC)`
        : `Rejected (credit limit used up): prepayment only (score ${d.score}, credit limit ${u(d.limit)} USDC, outstanding ${u(d.outstanding)} USDC)`;
    case "reject_default":
      return `Rejected (${d.defaults} default${d.defaults === 1 ? "" : "s"} on record): prepayment only (score ${d.score})`;
    case "reject_score":
      return d.failedNoLate
        ? `Rejected (late repayment on record): prepayment or a guarantee required (score ${d.score}, the ${policy.name} criteria require 0 late repayments)`
        : `Rejected (score too low): prepayment or a guarantee required (score ${d.score} < ${d.minScore})`;
    case "guarantee_approve":
      return `Approved with a guarantee: ${u(d.amount)} USDC on credit, ${d.termDays}-day term (buyer score ${d.score}, guarantor score ${d.guarantorScore}, guarantor credit limit ${u(d.guarantorLimit)} USDC, available for guarantee ${u(d.guarantorAvailable)} USDC)`;
    case "guarantee_reject":
      return d.guarantorEligible
        ? `Guarantee rejected: the requested ${u(d.requested)} USDC exceeds the ${u(d.guarantorAvailable)} USDC available for guarantee (guarantor score ${d.guarantorScore})`
        : `Guarantee rejected: the guarantor does not meet the ${policy.name} criteria (guarantor score ${d.guarantorScore})`;
  }
}

const BIGINT_KEYS = [
  "amount",
  "limit",
  "available",
  "offered",
  "requested",
  "outstanding",
  "guarantorLimit",
  "guarantorCap",
  "guarantorAvailable",
] as const;

/** Converts a decision received over HTTP (amounts as strings) back to bigint */
export function reviveDecision(wire: unknown): Decision {
  const d = { ...(wire as Record<string, unknown>) };
  for (const k of BIGINT_KEYS) {
    if (typeof d[k] === "string" || typeof d[k] === "number") d[k] = BigInt(d[k] as string);
  }
  return d as unknown as Decision;
}
