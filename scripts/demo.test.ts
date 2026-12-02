/** End-to-end regression test: runs the seed and scenes 1 to 5 on anvil + mock HSP and checks the expected values. */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { scene1 } from "./scene1.js";
import { scene2 } from "./scene2.js";
import { scene3 } from "./scene3.js";
import { scene4 } from "./scene4.js";
import { scene5 } from "./scene5.js";
import { FAKE_AMOUNT, scene6 } from "./scene6.js";
import { seed } from "./seed.js";
import { pendingPaymentsFromLog, recoverPending } from "./lib/recover.js";
import { USDC } from "../agents/src/policy.js";
import { createWorld, type World } from "./lib/world.js";

const hasAnvil = existsSync(path.join(homedir(), ".foundry", "bin", "anvil"));

describe.skipIf(!hasAnvil)("Demo scenario (anvil + mock HSP)", () => {
  let w: World;

  beforeAll(async () => {
    Object.assign(process.env, {
      LOG_QUIET: "1",
      AUTO_APPROVE: "1",
      HSP_MODE: "mock",
      LEDGER_RPC_URL: "",
      LEDGER_ADDRESS: "",
      MOCK_HSP_STEP_MS: "20",
      MOCK_HSP_POLL_MS: "10",
      LLM_DISABLED: "1",
    });
    w = await createWorld({ name: "test", fresh: true });
  }, 30_000);

  afterAll(async () => {
    await w?.close();
  });

  it("seed", () => seed(w), 30_000);
  it("scene 1: B with no history is rejected, 500 after a prepayment", () => scene1(w), 30_000);
  it("scene 2: records written by a fake seller do not count", () => scene2(w), 30_000);
  it("scene 3: different terms from each seller", () => scene3(w), 30_000);
  it("scene 4: reduced offer from the total outstanding balance, 700 after repayment", () => scene4(w), 30_000);
  it("scene 5: guarantee, default, guarantor payment", () => scene5(w), 30_000);
  it("scene 6: a false record by a trusted creditor does not raise the score or the limit", () => scene6(w), 30_000);

  it("with payment proofs off, the same false record would raise both (what scene 6 guards against)", async () => {
    // What the contract says about A after scene 6: the trusted creditor's 1,000 USDC record is counted
    const stats = await w.ledger.statsOf(w.A.address, w.trusted);
    expect(stats.paidTotal).toBe(8n * USDC + FAKE_AMOUNT);
    // What the Aggressive seller used: the record is left out
    const q = await w.A.requestCredit(w.refs.aggressive, "basic");
    expect(q.decision).toMatchObject({ kind: "approve", score: 620, limit: 8n * USDC });
  });

  it("the ledger holds no funds", async () => {
    expect(await w.ledger.pub.getBalance({ address: w.ledger.address })).toBe(0n);
  });

  it("a payment already recorded cannot be recorded again", async () => {
    // Settling the same order again still leaves only one ledger record
    const before = await w.ledger.statsOf(w.B.address, w.trusted);
    const again = await w.B.prepay(w.refs.aggressive, "basic");
    expect(again.done).toBe(true);
    const after = await w.ledger.statsOf(w.B.address, w.trusted);
    expect(after.paidCount).toBe(before.paidCount + 1);
  }, 30_000);
});

describe.skipIf(!hasAnvil)("When querying a finalized order returns 30001 (end to end through the fallback)", () => {
  let w: World;
  const lines: string[] = [];

  beforeAll(async () => {
    Object.assign(process.env, {
      LOG_QUIET: "1",
      AUTO_APPROVE: "1",
      HSP_MODE: "mock",
      LEDGER_RPC_URL: "",
      LEDGER_ADDRESS: "",
      MOCK_HSP_STEP_MS: "20",
      MOCK_HSP_POLL_MS: "10",
      MOCK_HSP_INVALID_AFTER_SAFE: "1",
      LLM_DISABLED: "1",
    });
    w = await createWorld({ name: "test-fallback", fresh: true });
    const { setLogSink } = await import("../agents/src/log.js");
    setLogSink((l) => lines.push(l));
  }, 30_000);

  afterAll(async () => {
    delete process.env.MOCK_HSP_INVALID_AFTER_SAFE;
    await w?.close();
  });

  it("the seed and scenes 1 to 5 end with the same expected values", async () => {
    await seed(w);
    await scene1(w);
    await scene2(w);
    await scene3(w);
    await scene4(w);
    await scene5(w);
  }, 60_000);

  it("the log shows every payment record as confirmed through the fallback", () => {
    const records = lines.map((l) => JSON.parse(l)).filter((e) => /^ledger\.record/.test(e.event));
    expect(records.length).toBe(6);
    for (const r of records) {
      expect(r.finality_source).toBe("hsp-gateway+onchain");
      expect(r.last_query_payment_status).toBe("payment-safe");
      expect(r.query_payment_error).toMatch(/30001/);
    }
  });
});

describe.skipIf(!hasAnvil)("When the run ends after a payment is submitted (resume)", () => {
  let w: World;
  const lines: string[] = [];

  beforeAll(async () => {
    Object.assign(process.env, {
      LOG_QUIET: "1",
      AUTO_APPROVE: "1",
      HSP_MODE: "mock",
      LEDGER_RPC_URL: "",
      LEDGER_ADDRESS: "",
      MOCK_HSP_STEP_MS: "20",
      MOCK_HSP_POLL_MS: "10",
      // Also covers the case where the order expires in the middle of the payment
      MOCK_HSP_TIMEOUT_AFTER_INCLUDED: "1",
      LLM_DISABLED: "1",
    });
    w = await createWorld({ name: "test-recover", fresh: true });
    const { setLogSink } = await import("../agents/src/log.js");
    setLogSink((l) => lines.push(l));
  }, 30_000);

  afterAll(async () => {
    delete process.env.MOCK_HSP_TIMEOUT_AFTER_INCLUDED;
    await w?.close();
  });

  /** Clears the order records as if the seller process had restarted */
  const forgetOrders = () => (w.conservative as any).orders.clear();
  /** Converts to the older format, in which the log had no product or payer address */
  const legacy = (ls: string[]) =>
    ls.map((l) => {
      const e = JSON.parse(l);
      if (e.event !== "buyer.pay_start") return l;
      const { payer: _p, product_id: _pid, iou_id: _i, ...rest } = e;
      return JSON.stringify(rest);
    });

  it("a payment cannot be confirmed once the seller has forgotten the order", async () => {
    const p = await w.B.startPrepay(w.refs.conservative, "basic");
    forgetOrders();
    await expect(w.B.finishPayment(p)).rejects.toThrow(/Not an order created by this seller/);
    expect((await w.ledger.statsOf(w.B.address, w.trusted)).paidCount).toBe(0);
  }, 30_000);

  it("finds the payment in the log that was submitted but not recorded, and records it without paying again", async () => {
    const pending = pendingPaymentsFromLog(legacy(lines));
    expect(pending.length).toBe(1);
    expect(pending[0]).toMatchObject({ kind: "prepaid", buyerActor: "Buyer:B", productId: undefined });
    expect(pending[0]!.order).toMatchObject({ amountRaw: 2_000_000n, payTo: w.conservative.address, merchantName: w.conservative.cfg.merchantName, mode: "mock" });

    const submits = () => lines.filter((l) => JSON.parse(l).event === "hsp.submit_payment").length;
    const before = submits();
    expect(await recoverPending(w, pending)).toBe(1);
    expect(submits()).toBe(before); // no new payment was submitted
    await w.expectScore(w.B, { seller: 500 });

    const rec = lines.map((l) => JSON.parse(l)).filter((e) => e.event === "ledger.recordPrepaid");
    expect(rec.length).toBe(1);
    expect(rec[0].flow_id).toBe(pending[0]!.flowId);
    expect(rec[0].finality_source).toBe("hsp-gateway+onchain");
    expect(rec[0].query_payment_error).toMatch(/payment timeout/);
  }, 30_000);

  it("a payment already recorded is not resumed again", async () => {
    expect(pendingPaymentsFromLog(lines).length).toBe(0);
    const old = pendingPaymentsFromLog(lines.filter((l) => !JSON.parse(l).event.startsWith("ledger.record")));
    expect(old.length).toBe(1);
    forgetOrders();
    expect(await recoverPending(w, old)).toBe(0);
    expect((await w.ledger.statsOf(w.B.address, w.trusted)).paidCount).toBe(1);
  }, 30_000);

  it("a repayment is resumed too, together with its IOU number", async () => {
    await w.A.prepay(w.refs.conservative, "basic");
    await w.A.prepay(w.refs.conservative, "basic");
    await w.A.prepay(w.refs.aggressive, "basic");
    const q = await w.A.requestCredit(w.refs.conservative, "basic");
    const credit = await w.A.acceptCredit(w.refs.conservative, q);
    // The seller forgets the order right after the repayment is submitted
    const submitted = await (w.A as any).startPayment(w.refs.conservative, "repayment", { iouId: credit.iouId });
    forgetOrders();
    await expect(w.A.finishPayment(submitted)).rejects.toThrow(/Not an order created by this seller/);

    const pending = pendingPaymentsFromLog(lines);
    expect(pending.length).toBe(1);
    expect(pending[0]).toMatchObject({ kind: "repayment", iouId: BigInt(credit.iouId), payer: w.A.address });
    expect(await recoverPending(w, pending)).toBe(1);
    expect((await w.ledger.getIOU(BigInt(credit.iouId))).status).toBe("Repaid");
  }, 60_000);
});
