/** 전 구간 회귀 테스트: anvil + mock HSP로 사전 준비와 장면 1~5를 돌려 기대값을 확인한다. */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { scene1 } from "./scene1.js";
import { scene2 } from "./scene2.js";
import { scene3 } from "./scene3.js";
import { scene4 } from "./scene4.js";
import { scene5 } from "./scene5.js";
import { seed } from "./seed.js";
import { pendingPaymentsFromLog, recoverPending } from "./lib/recover.js";
import { createWorld, type World } from "./lib/world.js";

const hasAnvil = existsSync(path.join(homedir(), ".foundry", "bin", "anvil"));

describe.skipIf(!hasAnvil)("데모 시나리오 (anvil + mock HSP)", () => {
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

  it("사전 준비", () => seed(w), 30_000);
  it("장면 1: 이력 없는 B는 거절, 선불 뒤 500", () => scene1(w), 30_000);
  it("장면 2: 가짜 판매자의 기록은 통하지 않는다", () => scene2(w), 30_000);
  it("장면 3: 판매자마다 다른 조건", () => scene3(w), 30_000);
  it("장면 4: 총 미결제 잔액으로 축소 제시, 상환 뒤 700", () => scene4(w), 30_000);
  it("장면 5: 보증, 부도, 대납", () => scene5(w), 30_000);

  it("장부는 자금을 보관하지 않는다", async () => {
    expect(await w.ledger.pub.getBalance({ address: w.ledger.address })).toBe(0n);
  });

  it("이미 기록한 결제를 다시 기록할 수 없다", async () => {
    // 같은 주문을 다시 정산해도 장부 기록은 한 번뿐이다
    const before = await w.ledger.statsOf(w.B.address, w.trusted);
    const again = await w.B.prepay(w.refs.aggressive, "basic");
    expect(again.done).toBe(true);
    const after = await w.ledger.statsOf(w.B.address, w.trusted);
    expect(after.paidCount).toBe(before.paidCount + 1);
  }, 30_000);
});

describe.skipIf(!hasAnvil)("확정된 주문 조회가 30001을 낼 때 (대체 경로로 전 구간)", () => {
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

  it("사전 준비와 장면 1~5가 같은 기대값으로 끝난다", async () => {
    await seed(w);
    await scene1(w);
    await scene2(w);
    await scene3(w);
    await scene4(w);
    await scene5(w);
  }, 60_000);

  it("모든 결제 기록이 대체 경로로 확인됐다고 로그에 남는다", () => {
    const records = lines.map((l) => JSON.parse(l)).filter((e) => /^ledger\.record/.test(e.event));
    expect(records.length).toBe(6);
    for (const r of records) {
      expect(r.finality_source).toBe("hsp-gateway+onchain");
      expect(r.last_query_payment_status).toBe("payment-safe");
      expect(r.query_payment_error).toMatch(/30001/);
    }
  });
});

describe.skipIf(!hasAnvil)("결제를 제출한 뒤 실행이 끝났을 때 (이어받기)", () => {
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
      // 주문의 유효 기한이 결제 도중에 지난 경우까지 함께 본다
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

  /** 판매자 프로세스가 다시 시작된 것처럼 주문 기록을 지운다 */
  const forgetOrders = () => (w.conservative as any).orders.clear();
  /** 상품·지불 주소가 로그에 없던 예전 형식으로 바꾼다 */
  const legacy = (ls: string[]) =>
    ls.map((l) => {
      const e = JSON.parse(l);
      if (e.event !== "buyer.pay_start") return l;
      const { payer: _p, product_id: _pid, iou_id: _i, ...rest } = e;
      return JSON.stringify(rest);
    });

  it("판매자가 주문을 잊으면 확인할 수 없다", async () => {
    const p = await w.B.startPrepay(w.refs.conservative, "basic");
    forgetOrders();
    await expect(w.B.finishPayment(p)).rejects.toThrow(/이 판매자가 만든 주문이 아닙니다/);
    expect((await w.ledger.statsOf(w.B.address, w.trusted)).paidCount).toBe(0);
  }, 30_000);

  it("로그에서 제출됐지만 기록되지 않은 결제를 찾아 다시 내지 않고 기록한다", async () => {
    const pending = pendingPaymentsFromLog(legacy(lines));
    expect(pending.length).toBe(1);
    expect(pending[0]).toMatchObject({ kind: "prepaid", buyerActor: "구매자:B", productId: undefined });
    expect(pending[0]!.order).toMatchObject({ amountRaw: 2_000_000n, payTo: w.conservative.address, merchantName: w.conservative.cfg.merchantName, mode: "mock" });

    const submits = () => lines.filter((l) => JSON.parse(l).event === "hsp.submit_payment").length;
    const before = submits();
    expect(await recoverPending(w, pending)).toBe(1);
    expect(submits()).toBe(before); // 새로 제출한 결제가 없다
    await w.expectScore(w.B, { seller: 500 });

    const rec = lines.map((l) => JSON.parse(l)).filter((e) => e.event === "ledger.recordPrepaid");
    expect(rec.length).toBe(1);
    expect(rec[0].flow_id).toBe(pending[0]!.flowId);
    expect(rec[0].finality_source).toBe("hsp-gateway+onchain");
    expect(rec[0].query_payment_error).toMatch(/payment timeout/);
  }, 30_000);

  it("이미 기록된 결제는 다시 이어받지 않는다", async () => {
    expect(pendingPaymentsFromLog(lines).length).toBe(0);
    const old = pendingPaymentsFromLog(lines.filter((l) => !JSON.parse(l).event.startsWith("ledger.record")));
    expect(old.length).toBe(1);
    forgetOrders();
    expect(await recoverPending(w, old)).toBe(0);
    expect((await w.ledger.statsOf(w.B.address, w.trusted)).paidCount).toBe(1);
  }, 30_000);

  it("상환 결제도 외상 번호와 함께 이어받는다", async () => {
    await w.A.prepay(w.refs.conservative, "basic");
    await w.A.prepay(w.refs.conservative, "basic");
    await w.A.prepay(w.refs.aggressive, "basic");
    const q = await w.A.requestCredit(w.refs.conservative, "basic");
    const credit = await w.A.acceptCredit(w.refs.conservative, q);
    // 상환을 제출한 직후 판매자가 주문을 잊는다
    const submitted = await (w.A as any).startPayment(w.refs.conservative, "repayment", { iouId: credit.iouId });
    forgetOrders();
    await expect(w.A.finishPayment(submitted)).rejects.toThrow(/이 판매자가 만든 주문이 아닙니다/);

    const pending = pendingPaymentsFromLog(lines);
    expect(pending.length).toBe(1);
    expect(pending[0]).toMatchObject({ kind: "repayment", iouId: BigInt(credit.iouId), payer: w.A.address });
    expect(await recoverPending(w, pending)).toBe(1);
    expect((await w.ledger.getIOU(BigInt(credit.iouId))).status).toBe("Repaid");
  }, 60_000);
});
