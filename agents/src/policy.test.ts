import { describe, expect, it } from "vitest";
import {
  AGGRESSIVE,
  CONSERVATIVE,
  MIN_AMOUNT,
  PER_CREDITOR_CAP,
  USDC,
  assess,
  computeScore,
  creditLimit,
  formatUsdc,
  type Applicant,
  type Stats,
} from "./policy.js";

/**
 * reference/credit_sim.py의 Agent를 그대로 옮긴 메모리 모델.
 * 같은 시나리오에서 assess()가 시뮬레이션과 같은 결과를 내는지 본다.
 */
class SimAgent {
  payments: Array<[creditor: string, amount: bigint, onTime: boolean]> = [];
  gSuccess: string[] = [];
  late = 0;
  defaults = 0;
  gCalled = 0;
  ownDebt = 0n;
  gDebt = 0n;

  stats(trusted?: Set<string>): Stats {
    const ps = this.payments.filter(([c]) => !trusted || trusted.has(c));
    const per = new Map<string, number>();
    for (const [c, amount, onTime] of ps) {
      if (onTime && amount >= MIN_AMOUNT) per.set(c, (per.get(c) ?? 0) + 1);
    }
    let qualified = 0;
    for (const n of per.values()) qualified += Math.min(PER_CREDITOR_CAP, n);
    return {
      qualifiedCount: qualified,
      creditorCount: per.size,
      paidTotal: ps.reduce((a, [, amt]) => a + amt, 0n),
      paidCount: ps.length,
      guaranteeSuccess: this.gSuccess.filter((c) => !trusted || trusted.has(c)).length,
      late: this.late,
      guarantorPaid: this.gCalled,
      defaults: this.defaults,
      outstanding: this.ownDebt + this.gDebt,
    };
  }

  applicant(trusted?: Set<string>): Applicant {
    const stats = this.stats(trusted);
    return { stats, score: computeScore(stats) };
  }
}

const TRUSTED = new Set(["보수형", "공격형"]);
const BASIC = 2n * USDC;
const PREMIUM = 5n * USDC;

describe("데모 시나리오 (credit_sim.py와 동일)", () => {
  const A = new SimAgent();
  const B = new SimAgent();
  const score = (x: SimAgent, all = false) => x.applicant(all ? undefined : TRUSTED).score;
  const ask = (p: typeof CONSERVATIVE, x: SimAgent, req: bigint, g?: SimAgent) =>
    assess(p, x.applicant(TRUSTED), req, g?.applicant(TRUSTED));

  it("사전 준비: A 650, B 400", () => {
    A.payments.push(["보수형", BASIC, true], ["보수형", BASIC, true], ["공격형", BASIC, true]);
    expect(score(A)).toBe(650);
    expect(score(B)).toBe(400);
  });

  it("장면 1: B는 두 판매자에게 거절되고, 선불 뒤 500", () => {
    expect(ask(CONSERVATIVE, B, BASIC)).toEqual({
      kind: "reject_score",
      score: 400,
      minScore: 650,
      failedNoLate: false,
    });
    expect(ask(AGGRESSIVE, B, BASIC)).toMatchObject({ kind: "reject_score", score: 400, minScore: 600 });
    B.payments.push(["보수형", BASIC, true]);
    expect(score(B)).toBe(500);
  });

  it("장면 2: 가짜 판매자의 기록은 전체 700, 판매자 기준 500, 여전히 거절", () => {
    for (let i = 0; i < 5; i++) B.payments.push(["가짜판매자", BASIC, true]);
    expect(score(B, true)).toBe(700);
    expect(score(B)).toBe(500);
    expect(ask(CONSERVATIVE, B, BASIC)).toMatchObject({ kind: "reject_score", score: 500 });
    expect(ask(AGGRESSIVE, B, BASIC)).toMatchObject({ kind: "reject_score", score: 500 });
  });

  it("장면 3: 보수형 4 USDC·3일, 공격형 6 USDC·7일", () => {
    expect(ask(CONSERVATIVE, A, BASIC)).toEqual({
      kind: "approve",
      amount: BASIC,
      score: 650,
      limit: 4n * USDC,
      available: 4n * USDC,
      termDays: 3,
    });
    expect(ask(AGGRESSIVE, A, BASIC)).toEqual({
      kind: "approve",
      amount: BASIC,
      score: 650,
      limit: 6n * USDC,
      available: 6n * USDC,
      termDays: 7,
    });
    A.ownDebt += BASIC;
    expect(score(A)).toBe(650);
  });

  it("장면 4: 공격형은 5 USDC 요청에 4 USDC까지만, 상환 후 A 700", () => {
    expect(ask(AGGRESSIVE, A, PREMIUM)).toEqual({
      kind: "reduced",
      offered: 4n * USDC,
      requested: PREMIUM,
      score: 650,
      limit: 6n * USDC,
      outstanding: 2n * USDC,
      termDays: 7,
    });
    A.ownDebt -= BASIC;
    A.payments.push(["보수형", BASIC, true]);
    expect(score(A)).toBe(700);
  });

  it("장면 5: A의 보증 가능액 2 USDC, 기한 1일", () => {
    expect(ask(CONSERVATIVE, B, BASIC)).toMatchObject({ kind: "reject_score", score: 500 });
    expect(ask(CONSERVATIVE, B, BASIC, A)).toEqual({
      kind: "guarantee_approve",
      amount: BASIC,
      score: 500,
      guarantorScore: 700,
      guarantorLimit: 4n * USDC,
      guarantorCap: 2n * USDC,
      guarantorAvailable: 2n * USDC,
      termDays: 1,
    });
    // 보증 가능액을 넘는 요청은 거절
    expect(ask(CONSERVATIVE, B, 3n * USDC, A)).toMatchObject({
      kind: "guarantee_reject",
      guarantorEligible: true,
      guarantorAvailable: 2n * USDC,
    });

    B.ownDebt += BASIC;
    A.gDebt += BASIC;
    expect(score(A)).toBe(700);
    expect(score(B)).toBe(450);
  });

  it("장면 5 대납 후: B 200, A 620, A는 보수형 자격 상실, 공격형 유지", () => {
    B.defaults += 1;
    B.ownDebt -= BASIC;
    A.gDebt -= BASIC;
    A.gCalled += 1;
    expect(score(A)).toBe(620);
    expect(score(B)).toBe(200);
    expect(score(B, true)).toBe(400);

    expect(ask(CONSERVATIVE, A, BASIC)).toEqual({
      kind: "reject_score",
      score: 620,
      minScore: 650,
      failedNoLate: false,
    });
    expect(ask(AGGRESSIVE, A, BASIC)).toEqual({
      kind: "approve",
      amount: BASIC,
      score: 620,
      limit: 8n * USDC,
      available: 8n * USDC,
      termDays: 7,
    });
    expect(ask(AGGRESSIVE, B, BASIC)).toEqual({ kind: "reject_default", score: 200, defaults: 1 });
    // 부도 이력이 있으면 보증이 있어도 선불만 가능
    expect(ask(AGGRESSIVE, B, BASIC, A)).toMatchObject({ kind: "reject_default" });
  });
});

describe("경계", () => {
  it("만점은 1000", () => {
    const m = new SimAgent();
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) m.payments.push([`s${i}`, BASIC, true]);
    m.gSuccess = Array(5).fill("s0");
    expect(m.applicant().score).toBe(1000);
  });

  it("0.01 USDC 결제 50건은 400 그대로", () => {
    const s = new SimAgent();
    for (let i = 0; i < 50; i++) s.payments.push(["보수형", 10_000n, true]);
    expect(s.applicant(TRUSTED).score).toBe(400);
  });

  it("가짜 판매자의 보증 성공은 가점 없음", () => {
    const g = new SimAgent();
    g.gSuccess = Array(5).fill("가짜판매자");
    expect(g.applicant(TRUSTED).score).toBe(400);
  });

  it("점수는 0 아래로 내려가지 않는다", () => {
    const d = new SimAgent();
    d.defaults = 2;
    expect(d.applicant(TRUSTED).score).toBe(0);
  });

  it("보수형은 연체가 있으면 점수가 넘어도 거절, 공격형은 승인", () => {
    const x = new SimAgent();
    for (const c of ["보수형", "공격형"]) for (let j = 0; j < 3; j++) x.payments.push([c, BASIC, true]);
    x.late = 1;
    const ap = x.applicant(TRUSTED);
    expect(ap.score).toBe(400 + 300 + 100 - 60);
    expect(assess(CONSERVATIVE, ap, BASIC)).toEqual({
      kind: "reject_score",
      score: 740,
      minScore: 650,
      failedNoLate: true,
    });
    expect(assess(AGGRESSIVE, ap, BASIC)).toMatchObject({ kind: "approve" });
  });

  it("한도가 소진되면 0을 제시한다", () => {
    const x = new SimAgent();
    x.payments.push(["보수형", BASIC, true], ["보수형", BASIC, true], ["공격형", BASIC, true]);
    x.ownDebt = 2n * USDC;
    x.gDebt = 2n * USDC; // 미결제 4 > 누적 6의 절반 -> -50 -> 600
    const ap = x.applicant(TRUSTED);
    expect(ap.score).toBe(600);
    expect(assess(AGGRESSIVE, ap, 3n * USDC)).toMatchObject({ kind: "reduced", offered: 2n * USDC });
    x.gDebt = 4n * USDC;
    expect(assess(AGGRESSIVE, x.applicant(TRUSTED), BASIC)).toMatchObject({ kind: "reduced", offered: 0n });
  });

  it("보증인이 기준 미달이면 보증 거절", () => {
    const b = new SimAgent();
    const g = new SimAgent();
    g.payments.push(["보수형", BASIC, true]);
    expect(assess(CONSERVATIVE, b.applicant(TRUSTED), BASIC, g.applicant(TRUSTED))).toMatchObject({
      kind: "guarantee_reject",
      guarantorEligible: false,
    });
  });

  it("이력이 없으면 한도 0", () => {
    expect(creditLimit(CONSERVATIVE, new SimAgent().stats())).toBe(0n);
    expect(creditLimit(AGGRESSIVE, new SimAgent().stats())).toBe(0n);
  });

  it("formatUsdc", () => {
    expect(formatUsdc(2_000_000n)).toBe("2");
    expect(formatUsdc(10_000n)).toBe("0.01");
    expect(formatUsdc(1_250_000n)).toBe("1.25");
    expect(formatUsdc(0n)).toBe("0");
  });
});
