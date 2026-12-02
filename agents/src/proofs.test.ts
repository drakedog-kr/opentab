import { describe, expect, it } from "vitest";
import type { Address, Hex } from "viem";
import { paymentRefOf } from "./hsp/flow.js";
import { ZERO_ADDRESS, type PaymentRecord } from "./ledger.js";
import { USDC, computeScore, creditLimit, AGGRESSIVE, type Stats } from "./policy.js";
import { ProofVerifier, guaranteedRepayments, provenStats, receiptOf, refOfReceipt, type RecordCheck } from "./proofs.js";

const A = "0x00000000000000000000000000000000000000aA" as Address;
const B = "0x00000000000000000000000000000000000000bB" as Address;
const SELLER_1 = "0x0000000000000000000000000000000000000c01" as Address;
const SELLER_2 = "0x0000000000000000000000000000000000000c02" as Address;

let n = 0;
/** A ledger record whose paymentRef is the hash of a live receipt for flowId */
function record(over: Partial<PaymentRecord> & { flowId?: string } = {}): PaymentRecord {
  const flowId = over.flowId ?? `flow-${++n}`;
  return {
    kind: "prepaid",
    buyer: A,
    creditor: SELLER_1,
    amountRaw: 2n * USDC,
    onTime: true,
    paymentRef: refOfReceipt(receiptOf("live", flowId)),
    tx: `0x${(++n).toString(16).padStart(64, "0")}` as Hex,
    block: BigInt(n),
    ...over,
  };
}
/** What HSP's payment record looks like for a payment that matches the record (field names of the real gateway) */
const hspRecord = (r: PaymentRecord, over: Record<string, unknown> = {}) => ({
  status: "payment-finalized",
  payer_address: r.buyer,
  to_pay_address: r.creditor,
  usd_amount: (Number(r.amountRaw) / 1e6).toString(),
  ...over,
});

describe("receipts", () => {
  it("a receipt hashes to the paymentRef the seller writes to the ledger", () => {
    expect(refOfReceipt(receiptOf("live", "abc"))).toBe(paymentRefOf("live", "abc").hash.toLowerCase());
    expect(receiptOf("mock", "mock-flow-1-ab")).toBe(paymentRefOf("mock", "mock-flow-1-ab").raw);
  });
});

describe("checking one ledger record against HSP", () => {
  const setup = (r: PaymentRecord, flowId: string, hsp: Record<string, unknown> | Error, mode: "live" | "mock" = "live") => {
    const calls: string[] = [];
    const v = new ProofVerifier(mode, async (id) => {
      calls.push(id);
      if (hsp instanceof Error) throw hsp;
      return hsp;
    });
    v.addReceipts([receiptOf("live", flowId)]);
    return { v, calls };
  };

  it("counts a record when HSP has the payment finalized, from this buyer, to this creditor, for this amount", async () => {
    const r = record({ flowId: "f1" });
    const { v, calls } = setup(r, "f1", hspRecord(r));
    expect(await v.check(r)).toMatchObject({ ok: true, flowId: "f1" });
    // A pass is kept: finality does not change, so HSP is not asked again
    await v.check(r);
    expect(calls).toEqual(["f1"]);
  });

  it("does not count a record nobody holds a receipt for (a record written with no HSP payment)", async () => {
    const v = new ProofVerifier("live", async () => {
      throw new Error("must not be called");
    });
    const fake = record({ paymentRef: refOfReceipt("fake:trusted-creditor-no-hsp-payment:1"), amountRaw: 1_000n * USDC });
    expect(await v.check(fake)).toMatchObject({ ok: false, reason: expect.stringMatching(/no receipt was presented/) });
    // Presenting the made-up text does not help either: it is not an HSP payment reference
    v.addReceipts(["fake:trusted-creditor-no-hsp-payment:1"]);
    expect((await v.check(fake)).reason).toMatch(/not an HSP payment reference/);
  });

  it.each([
    ["the creditor wrote a larger amount than was paid", (r: PaymentRecord) => hspRecord(r, { usd_amount: "2" }), { amountRaw: 1_000n * USDC }, /amount 2 USD differs/],
    ["the payment was made by someone else", (r: PaymentRecord) => hspRecord(r, { payer_address: B }), {}, /payer .* is not the buyer/],
    ["the payment went to another recipient", (r: PaymentRecord) => hspRecord(r, { to_pay_address: SELLER_2 }), {}, /recipient .* is not the creditor/],
    ["the payment is not final yet", (r: PaymentRecord) => hspRecord(r, { status: "payment-safe" }), {}, /payment-safe, not payment-finalized/],
    ["the payment failed", (r: PaymentRecord) => hspRecord(r, { status: "payment-failed" }), {}, /payment-failed/],
  ])("does not count a record when %s", async (_name, hsp, over, pattern) => {
    const r = record({ flowId: "f2", ...over });
    const { v } = setup(r, "f2", hsp(r));
    expect(await v.check(r)).toMatchObject({ ok: false, reason: expect.stringMatching(pattern) });
  });

  it("does not count a record when HSP does not know the payment, and asks again next time", async () => {
    const r = record({ flowId: "f3" });
    let known = false;
    const v = new ProofVerifier("live", async () => {
      if (!known) throw new Error("HSP gateway payment status lookup failed: HTTP 404, code 10003, payment not found");
      return hspRecord(r);
    });
    v.addReceipts([receiptOf("live", "f3")]);
    expect((await v.check(r)).reason).toMatch(/returned no payment record .*payment not found/);
    known = true; // a failed check is not kept
    expect((await v.check(r)).ok).toBe(true);
  });

  it("a live seller does not count a mock payment", async () => {
    const r = record({ paymentRef: refOfReceipt(receiptOf("mock", "mock-flow-1-ab")) });
    const v = new ProofVerifier("live", async () => hspRecord(r));
    v.addReceipts([receiptOf("mock", "mock-flow-1-ab")]);
    expect((await v.check(r)).reason).toMatch(/a mock HSP payment does not count in live mode/);
  });

  it("one receipt cannot vouch for two records", async () => {
    // The same real payment (2 USDC to seller 1) presented for a second record with the same reference at another creditor
    const real = record({ flowId: "f4" });
    const { v } = setup(real, "f4", hspRecord(real));
    expect((await v.check(real)).ok).toBe(true);
    const reused = record({ flowId: "f4", creditor: SELLER_2 });
    expect((await v.check(reused)).reason).toMatch(/recipient .* is not the creditor/);
  });
});

describe("stats a seller assesses with", () => {
  // A as the contract counts it for trust list [seller 1, seller 2], seen by seller 2:
  // seller 1 wrote 2 prepayments of 2 USDC, seller 2 (the assessor) wrote 1.
  const contract: Stats = { qualifiedCount: 3, creditorCount: 2, paidTotal: 6n * USDC, paidCount: 3, guaranteeSuccess: 0, late: 0, guarantorPaid: 0, defaults: 0, outstanding: 0n };
  const pairOf = (qualifiedCount: number, paidTotal: bigint, paidCount: number) => ({ qualifiedCount, creditorCount: qualifiedCount > 0 ? 1 : 0, paidTotal, paidCount });
  const pass = (r: PaymentRecord): RecordCheck => ({ record: r, ok: true });
  const fail = (r: PaymentRecord): RecordCheck => ({ record: r, ok: false, reason: "no receipt was presented for this record" });

  it("equals the contract's stats when every record of the other creditor is proven", () => {
    const pairs = [{ creditor: SELLER_1, contract: pairOf(2, 4n * USDC, 2), checks: [pass(record()), pass(record())] }];
    expect(provenStats(contract, pairs, [])).toEqual(contract);
    expect(computeScore(provenStats(contract, pairs, []))).toBe(650);
  });

  it("a false 1,000 USDC record by a trusted creditor raises neither the score nor the limit", () => {
    // What the contract says after the false record
    const inflated: Stats = { ...contract, qualifiedCount: 4, paidTotal: 1_006n * USDC, paidCount: 4 };
    expect(computeScore(inflated)).toBe(700);
    expect(creditLimit(AGGRESSIVE, inflated)).toBe(1_006n * USDC);

    const pairs = [{ creditor: SELLER_1, contract: pairOf(3, 1_004n * USDC, 3), checks: [pass(record()), pass(record()), fail(record({ amountRaw: 1_000n * USDC }))] }];
    const used = provenStats(inflated, pairs, []);
    expect(used).toEqual(contract);
    expect(computeScore(used)).toBe(650);
    expect(creditLimit(AGGRESSIVE, used)).toBe(6n * USDC);
  });

  it("when none of a creditor's records is proven, that creditor adds nothing: not even the per-creditor bonus", () => {
    const pairs = [{ creditor: SELLER_1, contract: pairOf(2, 4n * USDC, 2), checks: [fail(record()), fail(record())] }];
    const used = provenStats(contract, pairs, []);
    expect(used).toMatchObject({ qualifiedCount: 1, creditorCount: 1, paidTotal: 2n * USDC, paidCount: 1 });
    // The ledger's events could not be read at all (no checks): the same, fail closed
    expect(provenStats(contract, [{ creditor: SELLER_1, contract: pairOf(2, 4n * USDC, 2), checks: [] }], [])).toEqual(used);
  });

  it("a proven late repayment counts as paid but not as a qualifying payment, as on the contract", () => {
    const withLate: Stats = { ...contract, paidTotal: 8n * USDC, paidCount: 4, late: 1 };
    const pairs = [
      { creditor: SELLER_1, contract: pairOf(2, 6n * USDC, 3), checks: [pass(record()), pass(record()), pass(record({ kind: "repayment", onTime: false, iouId: 1n, guarantor: ZERO_ADDRESS }))] },
    ];
    expect(provenStats(withLate, pairs, [])).toEqual(withLate);
  });

  it("never counts more than the contract does, and never touches penalties or the outstanding balance", () => {
    const bad: Stats = { ...contract, late: 2, guarantorPaid: 1, defaults: 1, outstanding: 3n * USDC };
    // More proven records than the contract knows of cannot add anything
    const pairs = [{ creditor: SELLER_1, contract: pairOf(2, 4n * USDC, 2), checks: [pass(record()), pass(record()), pass(record()), pass(record())] }];
    expect(provenStats(bad, pairs, [])).toEqual(bad);
  });

  it("counts a guarantee success only when the repayment is proven, at least 1 USDC, and once per borrower", () => {
    const g = (over: Partial<PaymentRecord>) => record({ kind: "repayment", iouId: 1n, buyer: B, guarantor: A, ...over });
    const withGuarantees: Stats = { ...contract, guaranteeSuccess: 5 };
    const used = (list: Array<{ record: PaymentRecord; proven: boolean }>) => provenStats(withGuarantees, [], list).guaranteeSuccess;

    expect(used([{ record: g({}), proven: true }])).toBe(1);
    expect(used([{ record: g({}), proven: false }])).toBe(0); // the repayment has no HSP payment behind it
    expect(used([{ record: g({ amountRaw: 10_000n }), proven: true }])).toBe(0); // 0.01 USDC: below the minimum
    // Five small IOUs for one borrower the guarantor controls: one success, not five (+30 points, not +150)
    expect(used([1, 2, 3, 4, 5].map(() => ({ record: g({}), proven: true })))).toBe(1);
    // Different borrowers each count
    expect(used([{ record: g({}), proven: true }, { record: g({ buyer: SELLER_2 }), proven: true }])).toBe(2);
    // Never more than the contract counted
    expect(provenStats({ ...contract, guaranteeSuccess: 0 }, [], [{ record: g({}), proven: true }]).guaranteeSuccess).toBe(0);
  });

  it("finds the on-time repayments of IOUs an agent guaranteed, at trusted creditors only", () => {
    const records = [
      record({ kind: "repayment", buyer: B, guarantor: A, iouId: 1n }),
      record({ kind: "repayment", buyer: B, guarantor: A, iouId: 2n, onTime: false }), // late: not a success
      record({ kind: "repayment", buyer: B, guarantor: ZERO_ADDRESS, iouId: 3n }), // not guaranteed
      record({ kind: "repayment", buyer: B, guarantor: A, iouId: 4n, creditor: "0x00000000000000000000000000000000000000fF" }), // untrusted creditor
      record({ kind: "prepaid", buyer: B }),
    ];
    expect(guaranteedRepayments(records, A, [SELLER_1, SELLER_2]).map((r) => r.iouId)).toEqual([1n]);
  });
});
