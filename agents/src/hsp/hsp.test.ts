import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { HSP_ERR_QUOTE_EXPIRED, HSP_TOOLS, HspError, KNOWN_STATUSES, PAYMENT_STATUS_ORDER, buildArgs, selectPayToken } from "./client.js";
import type { ChainCheck, ChainVerifier } from "./chainFinality.js";
import {
  HspQueryUnavailable,
  InsufficientBalance,
  OrderStale,
  PaymentFailed,
  WaitTimeout,
  checkTypedData,
  createOrder,
  formatResultReport,
  payOrder,
  paymentRefOf,
  readOrderInfo,
  resultReport,
  usdString,
  verifySettlement,
  waitFinalized,
} from "./flow.js";
import { MockHspClient, parseUsd } from "./mock.js";

const noLog = () => {};
const yes = async () => true;
const USDC = 1_000_000n;

describe("mock HSP", () => {
  const seller = privateKeyToAccount(generatePrivateKey());
  const buyer = privateKeyToAccount(generatePrivateKey());

  it("gives the schemas of all 8 tools", () => {
    const hsp = new MockHspClient();
    for (const t of HSP_TOOLS) expect(hsp.inputSchema(t).type).toBe("object");
  });

  it("one payment proceeds all the way to finalized", async () => {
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
    // safe is not finality, so finalized must come separately after it
    expect(seen.indexOf("payment-safe")).toBeLessThan(seen.indexOf("payment-finalized"));
    expect(fin.ref.raw).toContain("mock");
    expect(fin.ref).toEqual(paymentRefOf("mock", order.flowId));
  });

  it("does not sign when the human does not approve", async () => {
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
    ).rejects.toThrow(/The human did not approve signing/);
    expect(await hsp.verifySignature(order.flowId)).toBe(false);
  });

  it("stops before signing when the pay-to address or the amount differs", async () => {
    const hsp = new MockHspClient();
    const order = await createOrder(hsp, { merchantName: "team", payTo: seller.address, amountRaw: 5n * USDC }, noLog, "s");
    const base = { flowId: order.flowId, account: buyer, approve: yes, log: noLog, actor: "b", maxFeeRaw: 0n };
    // The pay-to address in the data to sign differs from the address the buyer knows
    await expect(payOrder(hsp, { ...base, expectedPayTo: buyer.address, amountRaw: 5n * USDC })).rejects.toThrow(/pay-to address/);
    // The total HSP gave exceeds the agreed amount + the allowed fee
    await expect(payOrder(hsp, { ...base, expectedPayTo: seller.address, amountRaw: 2n * USDC })).rejects.toThrow(/more than the order amount \(fee\)/);
    expect(await hsp.verifySignature(order.flowId)).toBe(false);
  });

  it("an expired quote gives 30043, and payOrder starts again from prepare", async () => {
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

    // Time passes during the first approval and the quote expires -> the retry succeeds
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

  it("simulates a failed status", async () => {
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

  it("cannot be queried under another team name, and the same order cannot be submitted twice", async () => {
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

describe("calls that follow the real HSP schema", () => {
  const seller = privateKeyToAccount(generatePrivateKey());
  const buyer = privateKeyToAccount(generatePrivateKey());

  it("builds the order as a CartMandate and takes the network and token from get_chain_config", async () => {
    const hsp = new MockHspClient();
    const calls: Array<[string, any]> = [];
    const orig = hsp.call.bind(hsp);
    hsp.call = async (tool, args) => {
      calls.push([tool, args]);
      return orig(tool, args);
    };
    const order = await createOrder(hsp, { merchantName: "team", payTo: seller.address, amountRaw: 2n * USDC, description: "prepayment" }, noLog, "s");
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

  it("passes finalize and submit only the fields in the schema, with the values as received", async () => {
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

  it("signs for the total when a fee is added, and does not sign when it exceeds the allowed limit", async () => {
    const hsp = new MockHspClient({ stepMs: 10, feeRaw: 50_000n });
    const order = await createOrder(hsp, { merchantName: "team", payTo: seller.address, amountRaw: 2n * USDC }, noLog, "s");
    const base = { flowId: order.flowId, account: buyer, expectedPayTo: seller.address, amountRaw: 2n * USDC, approve: yes, log: noLog, actor: "b" };
    await expect(payOrder(hsp, { ...base, maxFeeRaw: 10_000n })).rejects.toThrow(/more than the order amount \(fee\)/);
    const paid = await payOrder(hsp, { ...base, maxFeeRaw: 100_000n });
    expect(paid.totalRaw).toBe(2_050_000n);
    expect(await hsp.verifySignature(order.flowId)).toBe(true);
  });

  it("rejects the data to sign when its token, amount or address differs", () => {
    const token = { address: "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238", chain_id: 11155111, decimals: 6, symbol: "USDC", payment_protocol: "eip3009" };
    const good = {
      domain: { name: "USDC", version: "2", chainId: 11155111, verifyingContract: token.address },
      primaryType: "TransferWithAuthorization",
      message: { from: buyer.address, to: seller.address, value: "2000000" },
    };
    const want = { protocol: "eip3009", payer: buyer.address, payTo: seller.address, token, totalRaw: 2_000_000n };
    expect(() => checkTypedData(good, want)).not.toThrow();
    expect(() => checkTypedData({ ...good, message: { ...good.message, to: buyer.address } }, want)).toThrow(/pay-to address/);
    expect(() => checkTypedData({ ...good, message: { ...good.message, value: "9000000" } }, want)).toThrow(/amount 9000000 \(token_total_raw/);
    expect(() => checkTypedData({ ...good, domain: { ...good.domain, verifyingContract: seller.address } }, want)).toThrow(/token contract/);
    expect(() => checkTypedData({ ...good, domain: { ...good.domain, chainId: 1 } }, want)).toThrow(/chainId/);
    expect(() => checkTypedData({ ...good, primaryType: "Permit" }, want)).toThrow(/primaryType/);
  });

  it("cannot pick a token that is not in get_chain_config", () => {
    const config = { networks: [{ chain_id: 1, name: "x" }], tokens: [{ address: "0xabc", chain_id: 1, decimals: 6, symbol: "T", payment_protocol: "permit2" }] };
    expect(() => selectPayToken(config)).toThrow(/payment token is not in get_chain_config/);
    expect(selectPayToken(config, { chainId: 1, address: "0xABC" }).token.payment_protocol).toBe("permit2");
  });

  it("usdString", () => {
    expect(usdString(2_000_000n)).toBe("2.00");
    expect(usdString(5_500_000n)).toBe("5.50");
    expect(usdString(10_000n)).toBe("0.01");
    expect(usdString(1_234_567n)).toBe("1.234567");
  });
});

describe("seller-side payment check (shape of a real query_payment response)", () => {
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
  // Values only, copied from a real server response on 2026-12-01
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

  it("passes when it matches the order and returns the amount received", () => {
    expect(verifySettlement(response(), { order, payer })).toMatchObject({ paidRaw: 1_000_101n, payer });
  });

  it("passes even when slightly less than the order amount is received because of the exchange rate", () => {
    const r = response();
    r.payment.pay_amount = "0.9995";
    expect(verifySettlement(r, { order, payer }).paidRaw).toBe(999_500n);
  });

  it.each([
    ["the merchant name is not verified", (r: any) => (r.attribution_verified = false), /verify the merchant name/],
    ["the pay-to address differs", (r: any) => (r.payment.to_pay_address = payer), /pay-to address/],
    ["the payer address differs", (r: any) => (r.payment.payer_address = order.payTo), /payer address/],
    ["the token differs", (r: any) => (r.payment.token_address = payer), /: token 0x/],
    ["the order differs", (r: any) => (r.payment.payment_request_id = "PAY-other"), /payment_request_id/],
    ["the USD amount differs", (r: any) => (r.payment.usd_amount = "0.5"), /USD amount/],
    ["the amount is too small", (r: any) => (r.payment.pay_amount = "0.9"), /more than 2% below the order/],
  ])("is not recorded when %s", (_name, mutate, pattern) => {
    const r = response();
    mutate(r);
    expect(() => verifySettlement(r, { order, payer })).toThrow(pattern);
  });
});

describe("when the HSP query returns error 30001 from the point of finality", () => {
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

  it("default (fallback off): reports that finality could not be confirmed and stops", async () => {
    const { hsp, order } = await submitted();
    const seen: string[] = [];
    const wait = waitFinalized(hsp, { flowId: order.flowId, merchantName: "team", intervalMs: 5, actor: "s", log: (_a, _e, _h, d) => seen.push(String(d?.status)) });
    await expect(wait).rejects.toBeInstanceOf(HspQueryUnavailable);
    await expect(wait).rejects.toThrow(/lookup error after payment-safe/);
    await expect(wait).rejects.toThrow(/HSP_FINALITY_FALLBACK/);
    expect(seen).toContain("payment-safe");
    expect(seen).not.toContain("payment-finalized");
  });

  it("fallback on: verifies on chain the transaction HSP reported and waits until it is finalized", async () => {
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
    expect(fin.response.status).toBe("payment-safe"); // HSP's last good response. It is not rewritten as finalized
    expect(verifier.calls.length).toBe(3);
    expect(verifier.calls[0]).toMatchObject({ token: order.token, from: buyer.address, to: seller.address });
    expect(verifier.calls[0].txHash).toMatch(/^mock-tx-/);
    expect(events).toContain("hsp.query_payment.error");
    expect(events.at(-1)).toBe("chain.finalized");
  });

  it("fallback on: does not record when the transaction failed on chain or the amount falls short", async () => {
    const a = await submitted();
    const base = { merchantName: "team", intervalMs: 5, actor: "s", log: noLog };
    const on = (v: ChainVerifier, order: { token: string }) => ({ chain: { verifier: v, token: order.token, payer: buyer.address, payTo: seller.address, minRaw: 2n * USDC } });
    await expect(waitFinalized(a.hsp, { ...base, flowId: a.order.flowId, fallback: on(stub([{ success: false }]), a.order) })).rejects.toBeInstanceOf(PaymentFailed);
    const b = await submitted();
    await expect(
      waitFinalized(b.hsp, { ...base, flowId: b.order.flowId, fallback: on(stub([{ transferredRaw: 1n * USDC, finalized: true }]), b.order) }),
    ).rejects.toThrow(/less than the required amount/);
  });

  // Seen on the real server: the gateway payment record is payment-finalized while only query_payment returns 30001
  const gatewayRecord = (hsp: MockHspClient, order: { flowId: string; paymentRequestId: string }, over: Record<string, unknown> = {}) =>
    async (flowId: string) => {
      expect(flowId).toBe(order.flowId);
      // The gateway is read by flow_id alone, without a team name. In the mock the transaction hash comes from the response before the 30001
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

  it("fallback (gateway): when the HSP gateway's payment status is payment-finalized, finality is confirmed by it", async () => {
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
    // The seller-side check also passes with this record
    expect(verifySettlement(fin.response, { order, payer: buyer.address }).paidRaw).toBe(2n * USDC);
  });

  it("fallback (gateway): waits while the gateway is not yet finalized, and rejects a different transaction or a different order", async () => {
    const a = await submitted();
    let n = 0;
    const slow = async (flowId: string) => gatewayRecord(a.hsp, a.order, ++n < 3 ? { status: "payment-safe" } : {})(flowId);
    const fin = await waitFinalized(a.hsp, { flowId: a.order.flowId, merchantName: "team", intervalMs: 5, actor: "s", log: noLog, fallback: { gateway: slow } });
    expect(fin.finalitySource).toBe("hsp-gateway");
    expect(n).toBe(3);

    const b = await submitted();
    const base = { flowId: b.order.flowId, paymentRequestId: b.order.paymentRequestId, merchantName: "team", intervalMs: 5, actor: "s", log: noLog };
    await expect(waitFinalized(b.hsp, { ...base, fallback: { gateway: gatewayRecord(b.hsp, b.order, { tx_signature: "0xdead" }) } })).rejects.toThrow(/transaction hash/);
    await expect(waitFinalized(b.hsp, { ...base, fallback: { gateway: gatewayRecord(b.hsp, b.order, { payment_request_id: "PAY-other" }) } })).rejects.toThrow(/payment_request_id/);
    await expect(waitFinalized(b.hsp, { ...base, fallback: { gateway: gatewayRecord(b.hsp, b.order, { status: "payment-failed" }) } })).rejects.toBeInstanceOf(PaymentFailed);
  });

  it("split wait: finality can be confirmed even when asked again after it was reached (30001 from the first query)", async () => {
    const { hsp, order } = await submitted();
    await new Promise((r) => setTimeout(r, 100)); // until the mock moves on to the finalized step
    const base = { flowId: order.flowId, merchantName: "team", intervalMs: 5, actor: "s", log: noLog };
    // Without a fallback, the original error as is
    await expect(waitFinalized(hsp, base)).rejects.toThrow(/30001/);
    // By chain alone it cannot be confirmed, because there is no transaction hash reported by HSP
    const verifier = stub([{ finalized: true }]);
    const chain = { verifier, token: order.token, payer: buyer.address, payTo: seller.address, minRaw: 2n * USDC };
    await expect(waitFinalized(hsp, { ...base, fallback: { chain } })).rejects.toThrow(/30001/);
    expect(verifier.calls.length).toBe(0);
    // With a gateway, it is confirmed by matching on the order number
    const fin = await waitFinalized(hsp, { ...base, paymentRequestId: order.paymentRequestId, fallback: { gateway: gatewayRecord(hsp, order), chain } });
    expect(fin.finalitySource).toBe("hsp-gateway+onchain");
    expect(verifier.calls[0].txHash).toBe(hsp.txHashOf(order.flowId));
    expect(verifySettlement(fin.response, { order, payer: buyer.address }).paidRaw).toBe(2n * USDC);
  });

  it("split wait: resumes from the state seen in the earlier call", async () => {
    const hsp = new MockHspClient({ stepMs: 40, invalidAfterSafe: true });
    const order = await createOrder(hsp, { merchantName: "team", payTo: seller.address, amountRaw: 2n * USDC }, noLog, "s");
    await payOrder(hsp, { flowId: order.flowId, account: buyer, expectedPayTo: seller.address, amountRaw: 2n * USDC, maxFeeRaw: 0n, approve: yes, log: noLog, actor: "b" });
    const state = { last: "" };
    const verifier = stub([{ finalized: true }]);
    const args = { flowId: order.flowId, merchantName: "team", intervalMs: 5, actor: "s", log: noLog, state, fallback: { chain: { verifier, token: order.token, payer: buyer.address, payTo: seller.address, minRaw: 2n * USDC } } };
    // Waits briefly several times (like the seller's /settle)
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

  it("fallback (gateway + onchain): both must pass to count as finalized", async () => {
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

  it("when HSP works normally, HSP's payment-finalized is used even with the fallback on", async () => {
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

describe("when the order expiry passes mid-payment and the query returns payment timeout", () => {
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

  it("default (fallback off): reports that finality could not be confirmed and stops", async () => {
    const { hsp, order } = await submitted();
    const wait = waitFinalized(hsp, { flowId: order.flowId, merchantName: "team", intervalMs: 5, actor: "s", log: noLog });
    await expect(wait).rejects.toBeInstanceOf(HspQueryUnavailable);
    await expect(wait).rejects.toThrow(/lookup error after payment-included/);
    await expect(wait).rejects.toThrow(/payment timeout/);
  });

  it("fallback on: confirms finality from the gateway payment record and the chain", async () => {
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

  it("resuming without knowing the earlier state (restart) still confirms from the gateway record", async () => {
    const { hsp, order } = await submitted();
    await new Promise((r) => setTimeout(r, 120)); // queried for the first time after it is already finalized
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
    expect(fin.mcp?.lastStatus).toBe("not queried");
  });

  it("neither signs nor submits when approval is late and little time remains before the order expires", async () => {
    const hsp = new MockHspClient({ stepMs: 15 });
    const order = await createOrder(hsp, { merchantName: "team", payTo: seller.address, amountRaw: 2n * USDC }, noLog, "s");
    expect(Date.parse(order.expiresAt!)).toBeGreaterThan(Date.now() + 60 * 60_000);
    const events: string[] = [];
    const soon = new Date(Date.now() + 5 * 60_000).toISOString();
    await expect(payOrder(hsp, { ...pay, flowId: order.flowId, expiresAt: soon, log: (_a, e) => events.push(e) })).rejects.toBeInstanceOf(OrderStale);
    expect(events).not.toContain("hsp.sign");
    expect(events).not.toContain("hsp.submit_payment");
    // With plenty of time left, the payment goes through as usual
    await payOrder(hsp, { ...pay, flowId: order.flowId, expiresAt: order.expiresAt });
    expect((await waitFinalized(hsp, { flowId: order.flowId, merchantName: "team", intervalMs: 5, actor: "s", log: noLog })).status).toBe("payment-finalized");
  });
});

describe("statuses and checks from the HSP Agentic Payment guide (revision 2026-10-30)", () => {
  const seller = privateKeyToAccount(generatePrivateKey());
  const buyer = privateKeyToAccount(generatePrivateKey());
  const pay = { account: buyer, expectedPayTo: seller.address, amountRaw: 2n * USDC, maxFeeRaw: 0n, approve: yes, log: noLog, actor: "b" };

  async function submitted(opts: ConstructorParameters<typeof MockHspClient>[0] = {}) {
    const hsp = new MockHspClient({ stepMs: 15, ...opts });
    const order = await createOrder(hsp, { merchantName: "team", payTo: seller.address, amountRaw: 2n * USDC }, noLog, "s");
    await payOrder(hsp, { ...pay, flowId: order.flowId });
    return { hsp, order };
  }
  /** Makes query_payment report a scripted sequence of statuses (the last one repeats). Everything else is the mock's own response */
  function script(hsp: MockHspClient, statuses: string[], payment: Record<string, unknown> = {}) {
    const real = hsp.call.bind(hsp);
    let i = 0;
    hsp.call = async (tool, args) => {
      const res = await real(tool, args);
      if (tool !== "query_payment") return res;
      const status = statuses[Math.min(i++, statuses.length - 1)]!;
      return { ...res, status, payment: { status, ...payment } };
    };
  }
  type Logged = { event: string; human: string; data: any };
  const recorder = () => {
    const logged: Logged[] = [];
    return { logged, log: (_a: string, event: string, human: string, data?: any) => void logged.push({ event, human, data }) };
  };

  it("lists the guide's statuses, with payment-processing among the ones still in progress", () => {
    expect([...PAYMENT_STATUS_ORDER]).toEqual(["payment-submitted", "payment-verified", "payment-processing", "payment-included", "payment-safe", "payment-finalized"]);
    for (const s of ["payment-timeout", "payment-failed", "payment-required"]) expect(KNOWN_STATUSES.has(s)).toBe(true);
  });

  it("payment-timeout is recoverable: the same payment keeps being queried until it is finalized", async () => {
    const { hsp, order } = await submitted();
    script(hsp, ["payment-submitted", "payment-timeout", "payment-timeout", "payment-processing", "payment-included", "payment-safe", "payment-finalized"]);
    const { logged, log } = recorder();
    const fin = await waitFinalized(hsp, { flowId: order.flowId, merchantName: "team", intervalMs: 2, actor: "s", log });
    expect(fin.status).toBe("payment-finalized");
    expect(fin.finalitySource).toBe("hsp");
    const timeouts = logged.filter((l) => l.event === "hsp.payment_timeout");
    expect(timeouts.length).toBe(1); // reported once, not once per query
    expect(timeouts[0]!.human).toMatch(/remains recoverable/);
    expect(timeouts[0]!.human).toMatch(/no new order is created/);
    expect(logged.map((l) => l.event)).not.toContain("hsp.unrecognized_status");
  });

  it("payment-timeout in the gateway payment record is also not a failure (fallback)", async () => {
    const { hsp, order } = await submitted({ invalidAfterSafe: true });
    let n = 0;
    const gateway = async (flowId: string) => ({ ...hsp.gatewayRecord(flowId), ...(++n < 3 ? { status: "payment-timeout" } : {}) });
    const { logged, log } = recorder();
    const fin = await waitFinalized(hsp, { flowId: order.flowId, merchantName: "team", intervalMs: 5, actor: "s", log, paymentRequestId: order.paymentRequestId, fallback: { gateway } });
    expect(fin.finalitySource).toBe("hsp-gateway");
    expect(n).toBeGreaterThanOrEqual(3);
    expect(logged.filter((l) => l.event === "hsp.payment_timeout").length).toBe(1);
  });

  it("a status outside the guide is shown as returned: neither failure nor success is inferred from its name", async () => {
    const { hsp, order } = await submitted();
    // Names that look like failures. The guide lists only payment-failed as failed.
    script(hsp, ["payment-expired", "payment-cancelled", "payment-expired", "payment-finalized"]);
    const { logged, log } = recorder();
    const fin = await waitFinalized(hsp, { flowId: order.flowId, merchantName: "team", intervalMs: 2, actor: "s", log });
    expect(fin.status).toBe("payment-finalized");
    const unknown = logged.filter((l) => l.event === "hsp.unrecognized_status");
    expect(unknown.map((l) => l.data.unrecognized_status)).toEqual(["payment-expired", "payment-cancelled"]); // each once
    expect(unknown[0]!.human).toMatch(/neither success nor failure is assumed/);

    // A status that never becomes final is not reported as finalized either: the wait ends as "not finalized yet"
    const b = await submitted();
    script(b.hsp, ["payment-done"]);
    await expect(waitFinalized(b.hsp, { flowId: b.order.flowId, merchantName: "team", intervalMs: 2, timeoutMs: 30, actor: "s", log: noLog })).rejects.toBeInstanceOf(WaitTimeout);
  });

  it("payment-failed stops the wait and carries payment.status_reason", async () => {
    const { hsp, order } = await submitted();
    script(hsp, ["payment-submitted", "payment-failed"], { status_reason: "Insufficient token balance" });
    const wait = waitFinalized(hsp, { flowId: order.flowId, merchantName: "team", intervalMs: 2, actor: "s", log: noLog });
    await expect(wait).rejects.toBeInstanceOf(PaymentFailed);
    await expect(wait).rejects.toMatchObject({ status: "payment-failed", reason: "Insufficient token balance" });
    await expect(wait).rejects.toThrow(/Insufficient token balance/);
  });

  it("reports Pending confirmation once, with both identifiers, and keeps the payment (no failure)", async () => {
    const { hsp, order } = await submitted();
    script(hsp, ["payment-submitted"]);
    const { logged, log } = recorder();
    const state = { last: "" };
    const base = { flowId: order.flowId, paymentRequestId: order.paymentRequestId, merchantName: "team", intervalMs: 3, timeoutMs: 40, pendingAfterMs: 10, actor: "s", log, state };
    await expect(waitFinalized(hsp, base)).rejects.toBeInstanceOf(WaitTimeout); // not finalized yet, not a failure
    await expect(waitFinalized(hsp, base)).rejects.toBeInstanceOf(WaitTimeout); // the wait is resumed with the same state
    const pending = logged.filter((l) => l.event === "hsp.pending_confirmation");
    expect(pending.length).toBe(1);
    expect(pending[0]!.human).toMatch(/Pending confirmation/);
    expect(pending[0]!.human).toContain(order.flowId);
    expect(pending[0]!.human).toContain(order.paymentRequestId);
    expect(pending[0]!.data).toMatchObject({ flow_id: order.flowId, payment_request_id: order.paymentRequestId, last_status: "payment-submitted" });

    // Once payment-safe has been reached, the payment is not reported as pending
    const b = await submitted();
    script(b.hsp, ["payment-safe"]);
    const r = recorder();
    await expect(waitFinalized(b.hsp, { ...base, flowId: b.order.flowId, state: { last: "" }, log: r.log })).rejects.toBeInstanceOf(WaitTimeout);
    expect(r.logged.map((l) => l.event)).not.toContain("hsp.pending_confirmation");
  });

  it("does not sign when the payer wallet holds less than token_total_raw", async () => {
    const hsp = new MockHspClient({ stepMs: 15, feeRaw: 1_000n });
    const order = await createOrder(hsp, { merchantName: "team", payTo: seller.address, amountRaw: 2n * USDC }, noLog, "s");
    const asked: any[] = [];
    const holds = (raw: bigint) => async (q: any) => (asked.push(q), raw);
    const events: string[] = [];
    const base = { ...pay, flowId: order.flowId, maxFeeRaw: 1_000n, log: (_a: string, e: string) => void events.push(e) };

    // Enough for the order amount, but not for the total with the fee
    const short = payOrder(hsp, { ...base, tokenBalance: holds(2n * USDC) });
    await expect(short).rejects.toBeInstanceOf(InsufficientBalance);
    await expect(short).rejects.toThrow(/A human must fund the wallet/);
    expect(asked[0]).toMatchObject({ owner: buyer.address, token: order.token, chainId: order.chainId });
    expect(events).toContain("hsp.balance_check");
    expect(events).not.toContain("hsp.sign");
    expect(await hsp.verifySignature(order.flowId)).toBe(false);

    // With exactly the total, the payment goes through
    await payOrder(hsp, { ...base, tokenBalance: holds(2n * USDC + 1_000n) });
    expect(await hsp.verifySignature(order.flowId)).toBe(true);
  });

  it("shows the team name, the network-fee treatment and the balance at approval, and does not sign under another team's name", async () => {
    const hsp = new MockHspClient({ stepMs: 15 });
    const order = await createOrder(hsp, { merchantName: "team", payTo: seller.address, amountRaw: 2n * USDC }, noLog, "s");
    const other = payOrder(hsp, { ...pay, flowId: order.flowId, expectedMerchantName: "other-team" });
    await expect(other).rejects.toThrow(/under team "team", not "other-team"/);
    expect(await hsp.verifySignature(order.flowId)).toBe(false);

    const shown: Array<Record<string, string>> = [];
    await payOrder(hsp, {
      ...pay,
      flowId: order.flowId,
      expectedMerchantName: "team",
      tokenBalance: async () => 5n * USDC,
      approve: async (_title, details) => (shown.push(details), true),
    });
    expect(shown.length).toBe(2); // before signing and again before submission
    for (const d of shown) {
      expect(d["Team (merchant_name)"]).toBe("team");
      expect(d["Pay-to address"]).toBe(seller.address);
      expect(d["Payer address"]).toBe(buyer.address);
      expect(d.token_total_raw).toMatch(/^2000000 /);
      expect(d["Network fee"]).toMatch(/gas_fee_advanced: false/);
      expect(d["Payer balance"]).toMatch(/covers the total/);
    }
  });

  it("takes the network-fee treatment from the order's gas_fee_advanced field (shape of a real get_order response)", async () => {
    const hsp = new MockHspClient();
    const answer = (res: Record<string, unknown> | Error) => {
      hsp.call = async () => {
        if (res instanceof Error) throw res;
        return res;
      };
    };
    // Field names and nesting copied from a real server response on 2026-12-01
    answer({ merchant_name: "OpenTab", status: "payment-required", gas_fee_configs: [{ gas_fee_advanced: false, network: "sepolia" }] });
    expect(await readOrderInfo(hsp, "f", "sepolia", noLog, "b")).toEqual({ merchantName: "OpenTab", gasFeeAdvanced: false });
    answer({ merchant_name: "OpenTab", gas_fee_configs: [{ gas_fee_advanced: false, network: "other" }, { gas_fee_advanced: true, network: "sepolia" }] });
    expect((await readOrderInfo(hsp, "f", "sepolia", noLog, "b")).gasFeeAdvanced).toBe(true);
    // Not stated for this network, or the lookup fails: reported as unavailable, never guessed
    answer({ merchant_name: "OpenTab", gas_fee_configs: [{ gas_fee_advanced: true, network: "a" }, { gas_fee_advanced: false, network: "b" }] });
    expect((await readOrderInfo(hsp, "f", "sepolia", noLog, "b")).gasFeeAdvanced).toBeUndefined();
    const events: string[] = [];
    answer(new HspError("gateway code 30001: payment invalid", "get_order", 30001));
    expect(await readOrderInfo(hsp, "f", "sepolia", (_a, e) => void events.push(e), "b")).toEqual({});
    expect(events).toEqual(["hsp.get_order.error"]);
  });

  it("builds the guide's result report from returned values only", () => {
    const response = {
      attribution_verified: true,
      status: "payment-finalized",
      payment: { network: "sepolia", to_pay_address: seller.address, payer_address: buyer.address, tx_signature: "0xabc" },
    };
    const report = resultReport({ status: "payment-finalized", merchantName: "OpenTab", response, tokenTotalRaw: 2_000_401n });
    expect(report).toEqual({
      "Payment status": "payment-finalized",
      "Hackathon team": "OpenTab",
      "Team attribution verified": "true",
      Network: "sepolia",
      "Raw authorization amount (raw units)": "2000401",
      "Recipient address": seller.address,
      "Payer address": buyer.address,
      "Transaction hash": "0xabc",
    });
    expect(formatResultReport(report).split("\n")[0]).toBe("HSP Agentic Payment — QA Result");

    // Nothing is filled in for a value that was not returned. Attribution is never reported as verified by default.
    const bare = resultReport({ status: "payment-submitted", merchantName: "OpenTab", response: { payment: { tx_signature: "" } } });
    expect(bare["Team attribution verified"]).toBe("unavailable");
    expect(bare["Transaction hash"]).toBe("unavailable");
    expect(bare["Raw authorization amount (raw units)"]).toBe("unavailable");
    expect(resultReport({ status: "s", merchantName: "t", response: { attribution_verified: false } })["Team attribution verified"]).toBe("false");
  });
});

describe("mock HSP kept state", () => {
  it("a later mock process still knows a payment submitted by an earlier one", async () => {
    const seller = privateKeyToAccount(generatePrivateKey());
    const buyer = privateKeyToAccount(generatePrivateKey());
    const stateFile = path.join(mkdtempSync(path.join(tmpdir(), "opentab-mock-")), "flows.jsonl");

    const first = new MockHspClient({ stepMs: 5, stateFile });
    const order = await createOrder(first, { merchantName: "team", payTo: seller.address, amountRaw: 2n * USDC }, noLog, "s");
    await payOrder(first, { flowId: order.flowId, account: buyer, expectedPayTo: seller.address, amountRaw: 2n * USDC, maxFeeRaw: 0n, approve: yes, log: noLog, actor: "b" });
    await new Promise((r) => setTimeout(r, 60));

    const later = new MockHspClient({ stepMs: 5, stateFile });
    expect(later.gatewayRecord(order.flowId)).toMatchObject({
      status: "payment-finalized",
      payer_address: buyer.address,
      to_pay_address: seller.address,
      usd_amount: "2",
      payment_request_id: order.paymentRequestId,
    });
    // A mock without the file knows nothing of it
    expect(() => new MockHspClient().gatewayRecord(order.flowId)).toThrow(/unknown flow_id/);
  });
});

describe("input schemas of the mock implementation and the real server", () => {
  // Compared with the summary fetched from the real server with `npm run hsp:check -- --save`
  const snapshot = JSON.parse(readFileSync(new URL("./live-schema.snapshot.json", import.meta.url), "utf8")) as {
    tools: Record<string, { properties: string[]; required: string[] }>;
  };

  it.each(HSP_TOOLS.map((t) => [t]))("%s has the same argument names and required flags", (tool) => {
    const mock = new MockHspClient().inputSchema(tool);
    expect(Object.keys(mock.properties ?? {}).sort()).toEqual(snapshot.tools[tool]!.properties);
    expect([...(mock.required ?? [])].sort()).toEqual(snapshot.tools[tool]!.required);
  });
});

describe("buildArgs", () => {
  it("includes only the fields in the schema and fails when a required field is empty", () => {
    const schema = { type: "object", properties: { a: {}, b: {} }, required: ["a"] };
    expect(buildArgs("get_order", schema, { a: 1, b: undefined, c: 3 })).toEqual({ a: 1 });
    expect(() => buildArgs("get_order", schema, { b: 2 })).toThrow(/required arguments without a value: a/);
  });

  it("parseUsd", () => {
    expect(parseUsd("2")).toBe(2_000_000n);
    expect(parseUsd("0.01")).toBe(10_000n);
    expect(() => parseUsd("abc")).toThrow();
  });
});
