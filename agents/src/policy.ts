/**
 * 판매자 심사 규칙. 순수 함수만 둔다.
 * 승인 여부, 한도, 기한은 전부 여기서 계산한다. LLM은 이 결과를 문장으로 옮길 뿐이다.
 * 기준은 reference/credit_sim.py의 assess()다.
 *
 * 금액은 USDC 6자리 정수(bigint)다. 1 USDC = 1_000_000n.
 */

export const USDC = 1_000_000n;
export const MIN_AMOUNT = 1_000_000n;
export const PER_CREDITOR_CAP = 3;
export const GUARANTEED_TERM_DAYS = 1;

/** 컨트랙트 statsOf()가 돌려주는 값. 가점 항목은 신뢰 채권자 범위, 감점과 잔액은 전체 기록. */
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
  name: "보수형",
  minScore: 650,
  needNoLate: true,
  limitRule: "avg2x",
  termDays: 3,
};

export const AGGRESSIVE: SellerPolicy = {
  name: "공격형",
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
      /** 자격은 되지만 한도를 넘는다. offered까지만 제시한다. offered가 0이면 선불만 가능. */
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
      /** 점수는 넘지만 추가 조건(연체 0건)에 걸린 경우 true */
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

/** 컨트랙트 _score()와 같은 계산. 체인 없이 검증할 때 쓴다. */
export function computeScore(s: Stats): number {
  let plus = 400;
  plus += Math.min(300, 50 * s.qualifiedCount);
  plus += Math.min(150, 50 * s.creditorCount);
  plus += Math.min(150, 30 * s.guaranteeSuccess);
  let minus = 60 * s.late + 80 * s.guarantorPaid + 300 * s.defaults;
  if (2n * s.outstanding > s.paidTotal) minus += 50;
  return Math.max(0, Math.min(1000, plus - minus));
}

/** 외상 한도. 보수형은 평균 결제액의 2배, 공격형은 누적 결제액. */
export function creditLimit(policy: SellerPolicy, s: Stats): bigint {
  if (policy.limitRule === "cumulative") return s.paidTotal;
  if (s.paidCount === 0) return 0n;
  return (2n * s.paidTotal) / BigInt(s.paidCount);
}

/** 최소 점수와 추가 조건을 충족하는가 (부도 이력은 따로 본다). */
export function meetsBar(policy: SellerPolicy, s: Stats, score: number): boolean {
  return score >= policy.minScore && !(policy.needNoLate && s.late > 0);
}

export interface Applicant {
  stats: Stats;
  /** 판매자가 신뢰하는 채권자 목록으로 계산한 점수 (컨트랙트 scoreOf) */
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

  // 부도 이력이 있으면 선불만 가능하다. 보증도 받지 않는다.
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
    const guarantorCap = guarantorLimit / 2n; // 보증인 한도의 50%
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

/** 6자리 정수를 "2", "0.5", "1.25" 같은 문자열로. */
export function formatUsdc(raw: bigint): string {
  const neg = raw < 0n;
  const v = neg ? -raw : raw;
  const whole = v / USDC;
  const frac = (v % USDC).toString().padStart(6, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole}${frac ? "." + frac : ""}`;
}

/** 판정 결과를 사람이 읽는 한 줄로. LLM이 없을 때의 고정 문장이자 로그 문장이다. */
export function describeDecision(policy: SellerPolicy, d: Decision): string {
  const u = formatUsdc;
  switch (d.kind) {
    case "approve":
      return `승인: ${u(d.amount)} USDC 외상, 기한 ${d.termDays}일 (점수 ${d.score}, 한도 ${u(d.limit)} USDC, 가용 ${u(d.available)} USDC)`;
    case "reduced":
      return d.offered > 0n
        ? `축소 제시: 요청 ${u(d.requested)} USDC 중 ${u(d.offered)} USDC까지 외상 가능, 기한 ${d.termDays}일 (점수 ${d.score}, 한도 ${u(d.limit)} USDC, 미결제 ${u(d.outstanding)} USDC)`
        : `거절(한도 소진): 선불만 가능 (점수 ${d.score}, 한도 ${u(d.limit)} USDC, 미결제 ${u(d.outstanding)} USDC)`;
    case "reject_default":
      return `거절(부도 이력 ${d.defaults}건): 선불만 가능 (점수 ${d.score})`;
    case "reject_score":
      return d.failedNoLate
        ? `거절(연체 이력): 선불 또는 보증 필요 (점수 ${d.score}, ${policy.name} 기준 연체 0건)`
        : `거절(점수 미달): 선불 또는 보증 필요 (점수 ${d.score} < ${d.minScore})`;
    case "guarantee_approve":
      return `보증 승인: ${u(d.amount)} USDC 외상, 기한 ${d.termDays}일 (본인 점수 ${d.score}, 보증인 점수 ${d.guarantorScore}, 보증인 한도 ${u(d.guarantorLimit)} USDC, 보증 가능 ${u(d.guarantorAvailable)} USDC)`;
    case "guarantee_reject":
      return d.guarantorEligible
        ? `보증 거절: 요청 ${u(d.requested)} USDC가 보증 가능액 ${u(d.guarantorAvailable)} USDC를 넘음 (보증인 점수 ${d.guarantorScore})`
        : `보증 거절: 보증인이 ${policy.name} 기준 미달 (보증인 점수 ${d.guarantorScore})`;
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

/** HTTP로 받은 판정(금액이 문자열)을 bigint로 되돌린다 */
export function reviveDecision(wire: unknown): Decision {
  const d = { ...(wire as Record<string, unknown>) };
  for (const k of BIGINT_KEYS) {
    if (typeof d[k] === "string" || typeof d[k] === "number") d[k] = BigInt(d[k] as string);
  }
  return d as unknown as Decision;
}
