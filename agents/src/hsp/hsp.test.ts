import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { HSP_ERR_QUOTE_EXPIRED, HSP_TOOLS, HspError, buildArgs, selectPayToken } from "./client.js";
import type { ChainCheck, ChainVerifier } from "./chainFinality.js";
import { HspQueryUnavailable, OrderStale, PaymentFailed, WaitTimeout, checkTypedData, createOrder, payOrder, paymentRefOf, usdString, verifySettlement, waitFinalized } from "./flow.js";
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

describe("판매 측 결제 확인 (실제 query_payment 응답 모양)", () => {
  const order = {
    flowId: "20d84d4b-bfd1-459e-8852-ac69d09e3a35",
    paymentRequestId: "PAY-mx4i975e-e2fef443",
    amountRaw: 1_000_000n,
    payTo: "0x4cBd19f9D7bF3eB5Fa8501C9CaEa7C121b84Acdb",
    merchantName: "OpenTab",
    mode: "live" as const,
    network: "sepolia",
    chainId: 11155111,
    token: "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238",
    tokenSymbol: "USDC",
    protocol: "eip3009",
  };
  const payer = "0xb6c2dc210814F0e5c0dff27bbd567b1ec9003c91";
  // 2026-12-01 실제 서버 응답에서 값만 옮긴 것
  const response = () => ({
    attribution_verified: true,
    expected_merchant_name: "OpenTab",
    flow_id: order.flowId,
    merchant_name: "OpenTab",
    payment: {
      amount: "1.000101",
      chain: "eip155:11155111",
      extra_protocol: "eip3009",
      network: "sepolia",
      pay_amount: "1.000101",
      payer_address: payer,
      payment_request_id: order.paymentRequestId,
      status: "payment-finalized",
      to_pay_address: order.payTo,
      token: "USDC",
      token_address: "0x1c7d4b196cb0c7b01d743fbc6116a902379c7238",
      usd_amount: "1",
    },
    payment_request_id: order.paymentRequestId,
    status: "payment-finalized",
  });

  it("주문과 같으면 통과하고 받은 수량을 돌려준다", () => {
    expect(verifySettlement(response(), { order, payer })).toMatchObject({ paidRaw: 1_000_101n, payer });
  });

  it("환율 때문에 주문 금액보다 조금 적게 받아도 통과한다", () => {
    const r = response();
    r.payment.pay_amount = "0.9995";
    expect(verifySettlement(r, { order, payer }).paidRaw).toBe(999_500n);
  });

  it.each([
    ["상점 이름 미확인", (r: any) => (r.attribution_verified = false), /상점 이름/],
    ["다른 수취 주소", (r: any) => (r.payment.to_pay_address = payer), /수취 주소/],
    ["다른 지불 주소", (r: any) => (r.payment.payer_address = order.payTo), /지불 주소/],
    ["다른 토큰", (r: any) => (r.payment.token_address = payer), /토큰/],
    ["다른 주문", (r: any) => (r.payment.payment_request_id = "PAY-other"), /payment_request_id/],
    ["다른 USD 금액", (r: any) => (r.payment.usd_amount = "0.5"), /USD 금액/],
    ["너무 적은 수량", (r: any) => (r.payment.pay_amount = "0.9"), /2% 넘게 적음/],
  ])("%s이면 기록하지 않는다", (_name, mutate, pattern) => {
    const r = response();
    mutate(r);
    expect(() => verifySettlement(r, { order, payer })).toThrow(pattern);
  });
});

describe("확정 시점부터 HSP 조회가 30001 오류를 낼 때", () => {
  const seller = privateKeyToAccount(generatePrivateKey());
  const buyer = privateKeyToAccount(generatePrivateKey());

  async function submitted() {
    const hsp = new MockHspClient({ stepMs: 15, invalidAfterSafe: true });
    const order = await createOrder(hsp, { merchantName: "team", payTo: seller.address, amountRaw: 2n * USDC }, noLog, "s");
    await payOrder(hsp, { flowId: order.flowId, account: buyer, expectedPayTo: seller.address, amountRaw: 2n * USDC, maxFeeRaw: 0n, approve: yes, log: noLog, actor: "b" });
    return { hsp, order };
  }
  const stub = (results: Array<Partial<ChainCheck>>): ChainVerifier & { calls: any[] } => {
    const calls: any[] = [];
    return {
      rpcUrl: "stub",
      calls,
      async check(p) {
        calls.push(p);
        const r = results[Math.min(calls.length - 1, results.length - 1)]!;
        return { success: true, transferredRaw: 2n * USDC, blockNumber: 100n, finalizedBlock: 90n, finalized: false, ...r };
      },
    };
  };

  it("기본(대체 경로 꺼짐): 확정을 확인하지 못했다고 알리고 멈춘다", async () => {
    const { hsp, order } = await submitted();
    const seen: string[] = [];
    const wait = waitFinalized(hsp, { flowId: order.flowId, merchantName: "team", intervalMs: 5, actor: "s", log: (_a, _e, _h, d) => seen.push(String(d?.status)) });
    await expect(wait).rejects.toBeInstanceOf(HspQueryUnavailable);
    await expect(wait).rejects.toThrow(/payment-safe 이후 조회 오류/);
    await expect(wait).rejects.toThrow(/HSP_FINALITY_FALLBACK/);
    expect(seen).toContain("payment-safe");
    expect(seen).not.toContain("payment-finalized");
  });

  it("대체 경로 켜짐: HSP가 알려 준 거래를 체인에서 검증하고, 확정될 때까지 기다린다", async () => {
    const { hsp, order } = await submitted();
    const verifier = stub([{ finalized: false }, { finalized: false }, { finalized: true, finalizedBlock: 120n }]);
    const events: string[] = [];
    const fin = await waitFinalized(hsp, {
      flowId: order.flowId,
      merchantName: "team",
      intervalMs: 5,
      actor: "s",
      log: (_a, e) => events.push(e),
      fallback: { chain: { verifier, token: order.token, payer: buyer.address, payTo: seller.address, minRaw: 2n * USDC } },
    });
    expect(fin.finalitySource).toBe("onchain");
    expect(fin.onchain).toMatchObject({ blockNumber: 100n, finalizedBlock: 120n });
    expect(fin.mcp?.lastStatus).toBe("payment-safe");
    expect(fin.response.status).toBe("payment-safe"); // HSP의 마지막 정상 응답. finalized로 바꿔 쓰지 않는다
    expect(verifier.calls.length).toBe(3);
    expect(verifier.calls[0]).toMatchObject({ token: order.token, from: buyer.address, to: seller.address });
    expect(verifier.calls[0].txHash).toMatch(/^mock-tx-/);
    expect(events).toContain("hsp.query_payment.error");
    expect(events.at(-1)).toBe("chain.finalized");
  });

  it("대체 경로 켜짐: 체인에서 실패했거나 수량이 모자라면 기록하지 않는다", async () => {
    const a = await submitted();
    const base = { merchantName: "team", intervalMs: 5, actor: "s", log: noLog };
    const on = (v: ChainVerifier, order: { token: string }) => ({ chain: { verifier: v, token: order.token, payer: buyer.address, payTo: seller.address, minRaw: 2n * USDC } });
    await expect(waitFinalized(a.hsp, { ...base, flowId: a.order.flowId, fallback: on(stub([{ success: false }]), a.order) })).rejects.toBeInstanceOf(PaymentFailed);
    const b = await submitted();
    await expect(
      waitFinalized(b.hsp, { ...base, flowId: b.order.flowId, fallback: on(stub([{ transferredRaw: 1n * USDC, finalized: true }]), b.order) }),
    ).rejects.toThrow(/필요한 수량/);
  });

  // 실제 서버에서 본 현상: 게이트웨이의 결제 기록은 payment-finalized인데 query_payment만 30001을 낸다
  const gatewayRecord = (hsp: MockHspClient, order: { flowId: string; paymentRequestId: string }, over: Record<string, unknown> = {}) =>
    async (flowId: string) => {
      expect(flowId).toBe(order.flowId);
      // 게이트웨이는 팀 이름 없이 flow_id만으로 읽힌다. mock에서는 30001이 나기 전의 응답에서 거래 해시를 얻는다
      return {
        payment_request_id: order.paymentRequestId,
        status: "payment-finalized",
        status_reason: "Block finalized",
        payer_address: buyer.address,
        to_pay_address: seller.address,
        token_address: order && "0x1c7d4b196cb0c7b01d743fbc6116a902379c7238",
        pay_amount: "2",
        usd_amount: "2",
        tx_signature: hsp.txHashOf(order.flowId),
        ...over,
      };
    };

  it("대체 경로(gateway): HSP 게이트웨이의 결제 상태가 payment-finalized면 그것으로 확정을 확인한다", async () => {
    const { hsp, order } = await submitted();
    const events: string[] = [];
    const fin = await waitFinalized(hsp, {
      flowId: order.flowId,
      merchantName: "team",
      intervalMs: 5,
      actor: "s",
      log: (_a, e) => events.push(e),
      fallback: { gateway: gatewayRecord(hsp, order) },
    });
    expect(fin.finalitySource).toBe("hsp-gateway");
    expect(fin.mcp).toMatchObject({ lastStatus: "payment-safe" });
    expect(fin.response.status).toBe("payment-finalized");
    expect((fin.response.payment as any).status_reason).toBe("Block finalized");
    expect(events).toContain("hsp.gateway_status");
    // 판매 측 확인도 이 기록으로 통과한다
    expect(verifySettlement(fin.response, { order, payer: buyer.address }).paidRaw).toBe(2n * USDC);
  });

  it("대체 경로(gateway): 게이트웨이가 아직 확정 전이면 기다리고, 다른 거래나 다른 주문이면 거부한다", async () => {
    const a = await submitted();
    let n = 0;
    const slow = async (flowId: string) => gatewayRecord(a.hsp, a.order, ++n < 3 ? { status: "payment-safe" } : {})(flowId);
    const fin = await waitFinalized(a.hsp, { flowId: a.order.flowId, merchantName: "team", intervalMs: 5, actor: "s", log: noLog, fallback: { gateway: slow } });
    expect(fin.finalitySource).toBe("hsp-gateway");
    expect(n).toBe(3);

    const b = await submitted();
    const base = { flowId: b.order.flowId, paymentRequestId: b.order.paymentRequestId, merchantName: "team", intervalMs: 5, actor: "s", log: noLog };
    await expect(waitFinalized(b.hsp, { ...base, fallback: { gateway: gatewayRecord(b.hsp, b.order, { tx_signature: "0xdead" }) } })).rejects.toThrow(/거래 해시/);
    await expect(waitFinalized(b.hsp, { ...base, fallback: { gateway: gatewayRecord(b.hsp, b.order, { payment_request_id: "PAY-other" }) } })).rejects.toThrow(/payment_request_id/);
    await expect(waitFinalized(b.hsp, { ...base, fallback: { gateway: gatewayRecord(b.hsp, b.order, { status: "payment-failed" }) } })).rejects.toBeInstanceOf(PaymentFailed);
  });

  it("나눠 기다릴 때: 이미 확정된 뒤에 다시 물어도(첫 조회부터 30001) 확인할 수 있다", async () => {
    const { hsp, order } = await submitted();
    await new Promise((r) => setTimeout(r, 100)); // mock이 확정 단계로 넘어갈 때까지
    const base = { flowId: order.flowId, merchantName: "team", intervalMs: 5, actor: "s", log: noLog };
    // 대체 경로가 없으면 원래 오류 그대로
    await expect(waitFinalized(hsp, base)).rejects.toThrow(/30001/);
    // 체인만으로는 HSP가 알려 준 거래 해시가 없어 확인할 수 없다
    const verifier = stub([{ finalized: true }]);
    const chain = { verifier, token: order.token, payer: buyer.address, payTo: seller.address, minRaw: 2n * USDC };
    await expect(waitFinalized(hsp, { ...base, fallback: { chain } })).rejects.toThrow(/30001/);
    expect(verifier.calls.length).toBe(0);
    // 게이트웨이가 있으면 주문 번호로 대조해 확인한다
    const fin = await waitFinalized(hsp, { ...base, paymentRequestId: order.paymentRequestId, fallback: { gateway: gatewayRecord(hsp, order), chain } });
    expect(fin.finalitySource).toBe("hsp-gateway+onchain");
    expect(verifier.calls[0].txHash).toBe(hsp.txHashOf(order.flowId));
    expect(verifySettlement(fin.response, { order, payer: buyer.address }).paidRaw).toBe(2n * USDC);
  });

  it("나눠 기다릴 때: 앞선 호출에서 본 상태를 이어받는다", async () => {
    const hsp = new MockHspClient({ stepMs: 40, invalidAfterSafe: true });
    const order = await createOrder(hsp, { merchantName: "team", payTo: seller.address, amountRaw: 2n * USDC }, noLog, "s");
    await payOrder(hsp, { flowId: order.flowId, account: buyer, expectedPayTo: seller.address, amountRaw: 2n * USDC, maxFeeRaw: 0n, approve: yes, log: noLog, actor: "b" });
    const state = { last: "" };
    const verifier = stub([{ finalized: true }]);
    const args = { flowId: order.flowId, merchantName: "team", intervalMs: 5, actor: "s", log: noLog, state, fallback: { chain: { verifier, token: order.token, payer: buyer.address, payTo: seller.address, minRaw: 2n * USDC } } };
    // 짧게 여러 번 기다린다 (판매자의 /settle처럼)
    let fin;
    for (let i = 0; i < 50 && !fin; i++) {
      try {
        fin = await waitFinalized(hsp, { ...args, timeoutMs: 15 });
      } catch (e) {
        if (!(e instanceof WaitTimeout)) throw e;
      }
    }
    expect(fin?.finalitySource).toBe("onchain");
    expect(fin?.mcp?.lastStatus).toBe("payment-safe");
  });

  it("대체 경로(gateway + onchain): 둘 다 통과해야 확정으로 본다", async () => {
    const { hsp, order } = await submitted();
    const verifier = stub([{ finalized: false }, { finalized: true, finalizedBlock: 120n }]);
    const fin = await waitFinalized(hsp, {
      flowId: order.flowId,
      merchantName: "team",
      intervalMs: 5,
      actor: "s",
      log: noLog,
      fallback: {
        gateway: gatewayRecord(hsp, order),
        chain: { verifier, token: order.token, payer: buyer.address, payTo: seller.address, minRaw: 2n * USDC },
      },
    });
    expect(fin.finalitySource).toBe("hsp-gateway+onchain");
    expect(verifier.calls.length).toBe(2);
    expect(fin.onchain?.finalizedBlock).toBe(120n);
  });

  it("HSP가 정상이면 대체 경로가 켜져 있어도 HSP의 payment-finalized를 쓴다", async () => {
    const hsp = new MockHspClient({ stepMs: 10 });
    const order = await createOrder(hsp, { merchantName: "team", payTo: seller.address, amountRaw: 2n * USDC }, noLog, "s");
    await payOrder(hsp, { flowId: order.flowId, account: buyer, expectedPayTo: seller.address, amountRaw: 2n * USDC, maxFeeRaw: 0n, approve: yes, log: noLog, actor: "b" });
    const verifier = stub([{ finalized: true }]);
    const fin = await waitFinalized(hsp, {
      flowId: order.flowId,
      merchantName: "team",
      intervalMs: 5,
      actor: "s",
      log: noLog,
      fallback: { chain: { verifier, token: order.token, payer: buyer.address, payTo: seller.address, minRaw: 2n * USDC } },
    });
    expect(fin.finalitySource).toBe("hsp");
    expect(verifier.calls.length).toBe(0);
  });
});

describe("주문의 유효 기한이 결제 도중에 지나 조회가 payment timeout을 낼 때", () => {
  const seller = privateKeyToAccount(generatePrivateKey());
  const buyer = privateKeyToAccount(generatePrivateKey());
  const pay = { account: buyer, expectedPayTo: seller.address, amountRaw: 2n * USDC, maxFeeRaw: 0n, approve: yes, log: noLog, actor: "b" };
  const chainOk: ChainVerifier = {
    rpcUrl: "stub",
    check: async () => ({ success: true, transferredRaw: 2n * USDC, blockNumber: 100n, finalizedBlock: 120n, finalized: true }),
  };

  async function submitted() {
    const hsp = new MockHspClient({ stepMs: 15, timeoutAfterIncluded: true });
    const order = await createOrder(hsp, { merchantName: "team", payTo: seller.address, amountRaw: 2n * USDC }, noLog, "s");
    await payOrder(hsp, { ...pay, flowId: order.flowId });
    return { hsp, order };
  }

  it("기본(대체 경로 꺼짐): 확정을 확인하지 못했다고 알리고 멈춘다", async () => {
    const { hsp, order } = await submitted();
    const wait = waitFinalized(hsp, { flowId: order.flowId, merchantName: "team", intervalMs: 5, actor: "s", log: noLog });
    await expect(wait).rejects.toBeInstanceOf(HspQueryUnavailable);
    await expect(wait).rejects.toThrow(/payment-included 이후 조회 오류/);
    await expect(wait).rejects.toThrow(/payment timeout/);
  });

  it("대체 경로 켜짐: 게이트웨이의 결제 기록과 체인으로 확정을 확인한다", async () => {
    const { hsp, order } = await submitted();
    const fin = await waitFinalized(hsp, {
      flowId: order.flowId,
      merchantName: "team",
      intervalMs: 5,
      actor: "s",
      log: noLog,
      paymentRequestId: order.paymentRequestId,
      fallback: {
        gateway: async (flowId) => hsp.gatewayRecord(flowId),
        chain: { verifier: chainOk, token: order.token, payer: buyer.address, payTo: seller.address, minRaw: 2n * USDC },
      },
    });
    expect(fin.finalitySource).toBe("hsp-gateway+onchain");
    expect(fin.mcp?.lastStatus).toBe("payment-included");
    expect(fin.mcp?.error).toMatch(/payment timeout/);
    expect(verifySettlement(fin.response, { order, payer: buyer.address }).paidRaw).toBe(2n * USDC);
  });

  it("앞선 상태를 모르는 채로 이어받아도(재시작) 게이트웨이 기록으로 확인한다", async () => {
    const { hsp, order } = await submitted();
    await new Promise((r) => setTimeout(r, 120)); // 이미 확정된 뒤에 처음 조회한다
    const fin = await waitFinalized(hsp, {
      flowId: order.flowId,
      merchantName: "team",
      intervalMs: 5,
      actor: "s",
      log: noLog,
      paymentRequestId: order.paymentRequestId,
      fallback: { gateway: async (flowId) => hsp.gatewayRecord(flowId) },
    });
    expect(fin.finalitySource).toBe("hsp-gateway");
    expect(fin.mcp?.lastStatus).toBe("조회 못 함");
  });

  it("승인이 늦어 유효 기한이 얼마 남지 않았으면 서명도 제출도 하지 않는다", async () => {
    const hsp = new MockHspClient({ stepMs: 15 });
    const order = await createOrder(hsp, { merchantName: "team", payTo: seller.address, amountRaw: 2n * USDC }, noLog, "s");
    expect(Date.parse(order.expiresAt!)).toBeGreaterThan(Date.now() + 60 * 60_000);
    const events: string[] = [];
    const soon = new Date(Date.now() + 5 * 60_000).toISOString();
    await expect(payOrder(hsp, { ...pay, flowId: order.flowId, expiresAt: soon, log: (_a, e) => events.push(e) })).rejects.toBeInstanceOf(OrderStale);
    expect(events).not.toContain("hsp.sign");
    expect(events).not.toContain("hsp.submit_payment");
    // 기한이 넉넉하면 그대로 결제된다
    await payOrder(hsp, { ...pay, flowId: order.flowId, expiresAt: order.expiresAt });
    expect((await waitFinalized(hsp, { flowId: order.flowId, merchantName: "team", intervalMs: 5, actor: "s", log: noLog })).status).toBe("payment-finalized");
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
