import { describe, expect, it } from "vitest";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { HSP_ERR_QUOTE_EXPIRED, HSP_TOOLS, HspError, buildArgs } from "./client.js";
import { PaymentFailed, createOrder, payOrder, paymentRefOf, waitFinalized } from "./flow.js";
import { MockHspClient, parseUsd } from "./mock.js";

const noLog = () => {};
const yes = async () => true;
const USDC = 1_000_000n;

describe("mock HSP", () => {
  const seller = privateKeyToAccount(generatePrivateKey());
  const buyer = privateKeyToAccount(generatePrivateKey());

  it("8개 도구의 스키마를 모두 준다", () => {
    const hsp = new MockHspClient();
    for (const t of HSP_TOOLS) expect(hsp.inputSchema(t).type).toBe("object");
  });

  it("결제 한 건이 finalized까지 진행된다", async () => {
    const hsp = new MockHspClient({ stepMs: 20 });
    const order = await createOrder(hsp, { merchantName: "team", payTo: seller.address, amountRaw: 2n * USDC }, noLog, "s");
    expect(order.flowId).toMatch(/^mock-flow-/);

    const seen: string[] = [];
    await payOrder(hsp, {
      flowId: order.flowId,
      account: buyer,
      expectedPayTo: seller.address,
      maxAmountRaw: 2n * USDC,
      approve: yes,
      log: noLog,
      actor: "b",
    });
    expect(await hsp.verifySignature(order.flowId)).toBe(true);

    const fin = await waitFinalized(hsp, {
      flowId: order.flowId,
      merchantName: "team",
      intervalMs: 5,
      actor: "s",
      log: (_a, _e, _h, d) => seen.push(String(d?.status)),
    });
    expect(fin.status).toBe("payment-finalized");
    expect(fin.response.mock).toBe(true);
    expect(seen[0]).toBe("payment-submitted");
    expect(seen.at(-1)).toBe("payment-finalized");
    // safe는 확정이 아니므로 그 뒤에 finalized가 따로 와야 한다
    expect(seen.indexOf("payment-safe")).toBeLessThan(seen.indexOf("payment-finalized"));
    expect(fin.ref.raw).toContain("mock");
    expect(fin.ref).toEqual(paymentRefOf("mock", order.flowId));
  });

  it("사람이 승인하지 않으면 서명하지 않는다", async () => {
    const hsp = new MockHspClient();
    const order = await createOrder(hsp, { merchantName: "team", payTo: seller.address, amountRaw: 2n * USDC }, noLog, "s");
    await expect(
      payOrder(hsp, {
        flowId: order.flowId,
        account: buyer,
        expectedPayTo: seller.address,
        maxAmountRaw: 2n * USDC,
        approve: async () => false,
        log: noLog,
        actor: "b",
      }),
    ).rejects.toThrow(/승인하지 않았습니다/);
    expect(await hsp.verifySignature(order.flowId)).toBe(false);
  });

  it("수취 주소나 금액이 다르면 서명 전에 중단한다", async () => {
    const hsp = new MockHspClient();
    const order = await createOrder(hsp, { merchantName: "team", payTo: seller.address, amountRaw: 5n * USDC }, noLog, "s");
    const base = { flowId: order.flowId, account: buyer, approve: yes, log: noLog, actor: "b" };
    await expect(payOrder(hsp, { ...base, expectedPayTo: buyer.address, maxAmountRaw: 5n * USDC })).rejects.toThrow(/수취 주소/);
    await expect(payOrder(hsp, { ...base, expectedPayTo: seller.address, maxAmountRaw: 2n * USDC })).rejects.toThrow(/한도/);
  });

  it("견적이 만료되면 30043, payOrder는 prepare부터 다시 한다", async () => {
    let t = 1_000_000;
    const hsp = new MockHspClient({ now: () => t });
    const order = await createOrder(hsp, { merchantName: "team", payTo: seller.address, amountRaw: 2n * USDC }, noLog, "s");
    const prep = await hsp.preparePayment({ flow_id: order.flowId, payer: buyer.address, protocol: "eip3009" });
    t += 5 * 60_000 + 1;
    await expect(
      hsp.finalizePayment({ flow_id: order.flowId, quote_id: prep.quote_id, signature: "0x00" }),
    ).rejects.toMatchObject({ code: HSP_ERR_QUOTE_EXPIRED });

    // 첫 승인 때 시간이 흘러 만료 -> 재시도해서 성공
    let approvals = 0;
    const events: string[] = [];
    await payOrder(hsp, {
      flowId: order.flowId,
      account: buyer,
      expectedPayTo: seller.address,
      maxAmountRaw: 2n * USDC,
      approve: async () => {
        if (++approvals === 1) t += 5 * 60_000 + 1;
        return true;
      },
      log: (_a, e) => events.push(e),
      actor: "b",
    });
    expect(events).toContain("hsp.quote_expired");
    expect(events.at(-1)).toBe("hsp.submit_payment");
  });

  it("실패 상태를 흉내 낸다", async () => {
    const hsp = new MockHspClient({ stepMs: 10 });
    const order = await createOrder(hsp, { merchantName: "team", payTo: seller.address, amountRaw: 2n * USDC }, noLog, "s");
    hsp.failNextPayment();
    await payOrder(hsp, {
      flowId: order.flowId,
      account: buyer,
      expectedPayTo: seller.address,
      maxAmountRaw: 2n * USDC,
      approve: yes,
      log: noLog,
      actor: "b",
    });
    await expect(
      waitFinalized(hsp, { flowId: order.flowId, merchantName: "team", intervalMs: 5, log: noLog, actor: "s" }),
    ).rejects.toBeInstanceOf(PaymentFailed);
  });

  it("다른 팀 이름으로는 조회할 수 없고, 같은 주문을 두 번 제출할 수 없다", async () => {
    const hsp = new MockHspClient({ stepMs: 10 });
    const order = await createOrder(hsp, { merchantName: "team", payTo: seller.address, amountRaw: 2n * USDC }, noLog, "s");
    await expect(hsp.queryPayment({ flow_id: order.flowId, expected_merchant_name: "other" })).rejects.toBeInstanceOf(HspError);
    const pay = () =>
      payOrder(hsp, {
        flowId: order.flowId,
        account: buyer,
        expectedPayTo: seller.address,
        maxAmountRaw: 2n * USDC,
        approve: yes,
        log: noLog,
        actor: "b",
      });
    await pay();
    await expect(pay()).rejects.toBeInstanceOf(HspError);
  });
});

describe("buildArgs", () => {
  it("스키마에 있는 필드만 넣고, 필수 필드가 비면 실패한다", () => {
    const schema = { type: "object", properties: { a: {}, b: {} }, required: ["a"] };
    expect(buildArgs("get_order", schema, { a: 1, b: undefined, c: 3 })).toEqual({ a: 1 });
    expect(() => buildArgs("get_order", schema, { b: 2 })).toThrow(/필수 인자 a/);
  });

  it("parseUsd", () => {
    expect(parseUsd("2")).toBe(2_000_000n);
    expect(parseUsd("0.01")).toBe(10_000n);
    expect(() => parseUsd("abc")).toThrow();
  });
});
