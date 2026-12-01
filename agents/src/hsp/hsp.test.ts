import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { HSP_ERR_QUOTE_EXPIRED, HSP_TOOLS, HspError, buildArgs, selectPayToken } from "./client.js";
import { PaymentFailed, checkTypedData, createOrder, payOrder, paymentRefOf, usdString, waitFinalized } from "./flow.js";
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
      amountRaw: 2n * USDC,
      maxFeeRaw: 0n,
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
        amountRaw: 2n * USDC,
      maxFeeRaw: 0n,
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
    const base = { flowId: order.flowId, account: buyer, approve: yes, log: noLog, actor: "b", maxFeeRaw: 0n };
    // 서명할 데이터의 수취 주소가 구매자가 아는 주소와 다르다
    await expect(payOrder(hsp, { ...base, expectedPayTo: buyer.address, amountRaw: 5n * USDC })).rejects.toThrow(/수취 주소/);
    // HSP가 준 총액이 동의한 금액 + 허용 수수료를 넘는다
    await expect(payOrder(hsp, { ...base, expectedPayTo: seller.address, amountRaw: 2n * USDC })).rejects.toThrow(/수수료/);
    expect(await hsp.verifySignature(order.flowId)).toBe(false);
  });

  it("견적이 만료되면 30043, payOrder는 prepare부터 다시 한다", async () => {
    let t = 1_000_000;
    const hsp = new MockHspClient({ now: () => t });
    const order = await createOrder(hsp, { merchantName: "team", payTo: seller.address, amountRaw: 2n * USDC }, noLog, "s");
    const prep = await hsp.preparePayment({ flow_id: order.flowId, payer: buyer.address, protocol: "eip3009" });
    t += 5 * 60_000 + 1;
    await expect(
      hsp.finalizePayment({
        signature: "0x00",
        payment_payload: prep.payment_payload,
        payment_mandate_contents: prep.payment_mandate_contents,
        cart_hash: prep.cart_hash,
      }),
    ).rejects.toMatchObject({ code: HSP_ERR_QUOTE_EXPIRED });

    // 첫 승인 때 시간이 흘러 만료 -> 재시도해서 성공
    let approvals = 0;
    const events: string[] = [];
    await payOrder(hsp, {
      flowId: order.flowId,
      account: buyer,
      expectedPayTo: seller.address,
      amountRaw: 2n * USDC,
      maxFeeRaw: 0n,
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
      amountRaw: 2n * USDC,
      maxFeeRaw: 0n,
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
        amountRaw: 2n * USDC,
      maxFeeRaw: 0n,
        approve: yes,
        log: noLog,
        actor: "b",
      });
    await pay();
    await expect(pay()).rejects.toBeInstanceOf(HspError);
  });
});

describe("실제 HSP 스키마에 맞춘 호출", () => {
  const seller = privateKeyToAccount(generatePrivateKey());
  const buyer = privateKeyToAccount(generatePrivateKey());

  it("주문은 CartMandate로 만들고, 네트워크와 토큰은 get_chain_config에서 가져온다", async () => {
    const hsp = new MockHspClient();
    const calls: Array<[string, any]> = [];
    const orig = hsp.call.bind(hsp);
    hsp.call = async (tool, args) => {
      calls.push([tool, args]);
      return orig(tool, args);
    };
    const order = await createOrder(hsp, { merchantName: "team", payTo: seller.address, amountRaw: 2n * USDC, description: "선불" }, noLog, "s");
    const [, args] = calls.find(([t]) => t === "create_order")!;
    expect(Object.keys(args).sort()).toEqual(["cart_mandate", "merchant_name", "pay_to"]);
    const pr = args.cart_mandate.contents.payment_request;
    expect(pr.details.total.amount).toEqual({ currency: "USD", value: "2.00" });
    expect(pr.details.id).toBe(order.paymentRequestId);
    expect(pr.method_data).toHaveLength(1);
    expect(pr.method_data[0]).toMatchObject({
      supported_methods: "https://www.x402.org/",
      data: { x402Version: 2, network: "sepolia", chain_id: 11155111, coin: "USDC", pay_to: seller.address },
    });
    expect(args.cart_mandate.merchant_authorization).toBeUndefined();
    expect(order.protocol).toBe("eip3009");
  });

  it("finalize와 submit에는 스키마에 있는 필드만, 받은 값 그대로 넘긴다", async () => {
    const hsp = new MockHspClient({ stepMs: 10 });
    const calls: Array<[string, any]> = [];
    const results: Record<string, any> = {};
    const orig = hsp.call.bind(hsp);
    hsp.call = async (tool, args) => {
      calls.push([tool, args]);
      return (results[tool] = await orig(tool, args));
    };
    const order = await createOrder(hsp, { merchantName: "team", payTo: seller.address, amountRaw: 2n * USDC }, noLog, "s");
    await payOrder(hsp, { flowId: order.flowId, account: buyer, expectedPayTo: seller.address, amountRaw: 2n * USDC, maxFeeRaw: 0n, approve: yes, log: noLog, actor: "b" });
    const fin = calls.find(([t]) => t === "finalize_payment")![1];
    expect(Object.keys(fin).sort()).toEqual(["cart_hash", "payment_mandate_contents", "payment_payload", "signature"]);
    expect(fin.payment_payload).toEqual(results.prepare_payment.payment_payload);
    expect(fin.payment_mandate_contents).toEqual(results.prepare_payment.payment_mandate_contents);
    const sub = calls.find(([t]) => t === "submit_payment")![1];
    expect(sub).toEqual({ payment_mandate_json: results.finalize_payment.payment_mandate_json });
  });

  it("수수료가 붙으면 총액으로 서명하고, 허용 한도를 넘으면 서명하지 않는다", async () => {
    const hsp = new MockHspClient({ stepMs: 10, feeRaw: 50_000n });
    const order = await createOrder(hsp, { merchantName: "team", payTo: seller.address, amountRaw: 2n * USDC }, noLog, "s");
    const base = { flowId: order.flowId, account: buyer, expectedPayTo: seller.address, amountRaw: 2n * USDC, approve: yes, log: noLog, actor: "b" };
    await expect(payOrder(hsp, { ...base, maxFeeRaw: 10_000n })).rejects.toThrow(/수수료/);
    const paid = await payOrder(hsp, { ...base, maxFeeRaw: 100_000n });
    expect(paid.totalRaw).toBe(2_050_000n);
    expect(await hsp.verifySignature(order.flowId)).toBe(true);
  });

  it("서명할 데이터의 토큰, 금액, 주소가 다르면 거부한다", () => {
    const token = { address: "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238", chain_id: 11155111, decimals: 6, symbol: "USDC", payment_protocol: "eip3009" };
    const good = {
      domain: { name: "USDC", version: "2", chainId: 11155111, verifyingContract: token.address },
      primaryType: "TransferWithAuthorization",
      message: { from: buyer.address, to: seller.address, value: "2000000" },
    };
    const want = { protocol: "eip3009", payer: buyer.address, payTo: seller.address, token, totalRaw: 2_000_000n };
    expect(() => checkTypedData(good, want)).not.toThrow();
    expect(() => checkTypedData({ ...good, message: { ...good.message, to: buyer.address } }, want)).toThrow(/수취 주소/);
    expect(() => checkTypedData({ ...good, message: { ...good.message, value: "9000000" } }, want)).toThrow(/금액/);
    expect(() => checkTypedData({ ...good, domain: { ...good.domain, verifyingContract: seller.address } }, want)).toThrow(/토큰 컨트랙트/);
    expect(() => checkTypedData({ ...good, domain: { ...good.domain, chainId: 1 } }, want)).toThrow(/chainId/);
    expect(() => checkTypedData({ ...good, primaryType: "Permit" }, want)).toThrow(/primaryType/);
  });

  it("get_chain_config에 없는 토큰은 고르지 못한다", () => {
    const config = { networks: [{ chain_id: 1, name: "x" }], tokens: [{ address: "0xabc", chain_id: 1, decimals: 6, symbol: "T", payment_protocol: "permit2" }] };
    expect(() => selectPayToken(config)).toThrow(/결제 토큰이 없습니다/);
    expect(selectPayToken(config, { chainId: 1, address: "0xABC" }).token.payment_protocol).toBe("permit2");
  });

  it("usdString", () => {
    expect(usdString(2_000_000n)).toBe("2.00");
    expect(usdString(5_500_000n)).toBe("5.50");
    expect(usdString(10_000n)).toBe("0.01");
    expect(usdString(1_234_567n)).toBe("1.234567");
  });
});

describe("모의 구현과 실제 서버의 입력 스키마", () => {
  // `npm run hsp:check -- --save`로 실제 서버에서 받아 둔 요약과 비교한다
  const snapshot = JSON.parse(readFileSync(new URL("./live-schema.snapshot.json", import.meta.url), "utf8")) as {
    tools: Record<string, { properties: string[]; required: string[] }>;
  };

  it.each(HSP_TOOLS.map((t) => [t]))("%s의 인자 이름과 필수 여부가 같다", (tool) => {
    const mock = new MockHspClient().inputSchema(tool);
    expect(Object.keys(mock.properties ?? {}).sort()).toEqual(snapshot.tools[tool]!.properties);
    expect([...(mock.required ?? [])].sort()).toEqual(snapshot.tools[tool]!.required);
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
