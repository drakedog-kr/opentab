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
 * An in-memory model ported as-is from Agent in reference/credit_sim.py.
 * Checks that assess() gives the same results as the simulation in the same scenario.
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

const TRUSTED = new Set(["Conservative", "Aggressive"]);
const BASIC = 2n * USDC;
const PREMIUM = 5n * USDC;

describe("Demo scenario (same as credit_sim.py)", () => {
  const A = new SimAgent();
  const B = new SimAgent();
  const score = (x: SimAgent, all = false) => x.applicant(all ? undefined : TRUSTED).score;
  const ask = (p: typeof CONSERVATIVE, x: SimAgent, req: bigint, g?: SimAgent) =>
    assess(p, x.applicant(TRUSTED), req, g?.applicant(TRUSTED));

  it("Seed: A 650, B 400", () => {
    A.payments.push(["Conservative", BASIC, true], ["Conservative", BASIC, true], ["Aggressive", BASIC, true]);
    expect(score(A)).toBe(650);
    expect(score(B)).toBe(400);
  });

  it("Scene 1: B is rejected by both sellers, then 500 after a prepayment", () => {
    expect(ask(CONSERVATIVE, B, BASIC)).toEqual({
      kind: "reject_score",
      score: 400,
      minScore: 650,
      failedNoLate: false,
    });
    expect(ask(AGGRESSIVE, B, BASIC)).toMatchObject({ kind: "reject_score", score: 400, minScore: 600 });
    B.payments.push(["Conservative", BASIC, true]);
    expect(score(B)).toBe(500);
  });

  it("Scene 2: with the fake seller's records, all-records 700, seller-view 500, still rejected", () => {
    for (let i = 0; i < 5; i++) B.payments.push(["FakeSeller", BASIC, true]);
    expect(score(B, true)).toBe(700);
    expect(score(B)).toBe(500);
    expect(ask(CONSERVATIVE, B, BASIC)).toMatchObject({ kind: "reject_score", score: 500 });
    expect(ask(AGGRESSIVE, B, BASIC)).toMatchObject({ kind: "reject_score", score: 500 });
  });

  it("Scene 3: Conservative 4 USDC·3 days, Aggressive 6 USDC·7 days", () => {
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

  it("Scene 4: Aggressive offers only up to 4 USDC for a 5 USDC request, A 700 after repayment", () => {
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
    A.payments.push(["Conservative", BASIC, true]);
    expect(score(A)).toBe(700);
  });

  it("Scene 5: A can guarantee up to 2 USDC, term 1 day", () => {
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
    // A request above the amount available for guarantee is rejected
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

  it("Scene 5 after the guarantor payment: B 200, A 620, A no longer qualifies with Conservative, still qualifies with Aggressive", () => {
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
    // With a default on record, prepayment only even with a guarantee
    expect(ask(AGGRESSIVE, B, BASIC, A)).toMatchObject({ kind: "reject_default" });
  });
});

describe("Edge cases", () => {
  it("The maximum score is 1000", () => {
    const m = new SimAgent();
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) m.payments.push([`s${i}`, BASIC, true]);
    m.gSuccess = Array(5).fill("s0");
    expect(m.applicant().score).toBe(1000);
  });

  it("50 payments of 0.01 USDC leave the score at 400", () => {
    const s = new SimAgent();
    for (let i = 0; i < 50; i++) s.payments.push(["Conservative", 10_000n, true]);
    expect(s.applicant(TRUSTED).score).toBe(400);
  });

  it("Guarantee successes recorded by the fake seller earn no bonus", () => {
    const g = new SimAgent();
    g.gSuccess = Array(5).fill("FakeSeller");
    expect(g.applicant(TRUSTED).score).toBe(400);
  });

  it("The score does not go below 0", () => {
    const d = new SimAgent();
    d.defaults = 2;
    expect(d.applicant(TRUSTED).score).toBe(0);
  });

  it("Conservative rejects on a late repayment even when the score passes, Aggressive approves", () => {
    const x = new SimAgent();
    for (const c of ["Conservative", "Aggressive"]) for (let j = 0; j < 3; j++) x.payments.push([c, BASIC, true]);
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

  it("Offers 0 when the credit limit is used up", () => {
    const x = new SimAgent();
    x.payments.push(["Conservative", BASIC, true], ["Conservative", BASIC, true], ["Aggressive", BASIC, true]);
    x.ownDebt = 2n * USDC;
    x.gDebt = 2n * USDC; // outstanding 4 > half of total paid 6 -> -50 -> 600
    const ap = x.applicant(TRUSTED);
    expect(ap.score).toBe(600);
    expect(assess(AGGRESSIVE, ap, 3n * USDC)).toMatchObject({ kind: "reduced", offered: 2n * USDC });
    x.gDebt = 4n * USDC;
    expect(assess(AGGRESSIVE, x.applicant(TRUSTED), BASIC)).toMatchObject({ kind: "reduced", offered: 0n });
  });

  it("The guarantee is rejected when the guarantor does not meet the criteria", () => {
    const b = new SimAgent();
    const g = new SimAgent();
    g.payments.push(["Conservative", BASIC, true]);
    expect(assess(CONSERVATIVE, b.applicant(TRUSTED), BASIC, g.applicant(TRUSTED))).toMatchObject({
      kind: "guarantee_reject",
      guarantorEligible: false,
    });
  });

  it("Credit limit is 0 with no history", () => {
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
