/**
 * Resumes payments that were submitted in a previous run but never recorded on the ledger.
 *
 * The seller keeps its order records only in memory, so they are lost if the process ends (error, interruption) after a payment is submitted.
 * Here the orders are read back from that run's log (JSONL) and handed to the seller.
 *
 * - No payment is made again. Nothing new is signed or submitted.
 * - The seller checks finality and writes the ledger record the same way as always (settle). Nothing is recorded on the word of the log alone.
 * - A payment already recorded on the ledger (same paymentRef) is skipped.
 */
import { readFileSync } from "node:fs";
import type { Address } from "viem";
import { paymentRefOf, usdString, type Json, type Order, type WaitState } from "../../agents/src/hsp/index.js";
import { sameAddr } from "../../agents/src/ledger.js";
import { ledgerAbi } from "../../agents/src/ledgerAbi.js";
import { log } from "../../agents/src/log.js";
import { formatUsdc } from "../../agents/src/policy.js";
import type { OrderKind } from "../../agents/src/seller.js";
import type { World } from "./world.js";

/** A payment found in the log that was submitted but not recorded */
export interface PendingFromLog {
  flowId: string;
  kind: OrderKind;
  /** Log name of the agent that paid (e.g. "Buyer:B") */
  buyerActor: string;
  payer?: string;
  productId?: string;
  iouId?: bigint;
  order: Order;
  /** Last status seen through query_payment in the previous run */
  waitState: WaitState;
}

type Ev = Record<string, any>;

/** Finds the payments in a run log (JSONL lines) that were submitted but not recorded on the ledger */
export function pendingPaymentsFromLog(lines: string[]): PendingFromLog[] {
  const events: Ev[] = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      // Skip lines that are not log entries
    }
  }
  const flowsOf = (test: (event: string) => boolean) => new Set(events.filter((e) => test(String(e.event)) && e.flow_id).map((e) => String(e.flow_id)));
  const submitted = flowsOf((ev) => ev === "hsp.submit_payment" || ev === "hsp.submit_payment.uncertain");
  const recorded = flowsOf((ev) => ev.startsWith("ledger.record"));
  const failed = flowsOf((ev) => ev === "hsp.payment_failed");

  const out: PendingFromLog[] = [];
  for (const flowId of submitted) {
    if (recorded.has(flowId) || failed.has(flowId)) continue;
    const created = events.findIndex((e) => e.event === "hsp.create_order" && e.flow_id === flowId);
    const start = events.find((e) => e.event === "buyer.pay_start" && e.flow_id === flowId);
    if (created < 0 || !start) throw new Error(`The log has no order-creation or payment-start entry for flow_id ${flowId}.`);
    const co = events[created]!;
    const contents = co.args?.cart_mandate?.contents;
    const x402 = contents?.payment_request?.method_data?.[0]?.data;
    const total = contents?.payment_request?.details?.total?.amount?.value;
    if (!x402 || typeof total !== "string") throw new Error(`Cannot read the order-creation entry in the log (flow_id ${flowId}).`);
    const amountRaw = BigInt(start.amount_raw);
    if (usdString(amountRaw) !== total) throw new Error(`The order amounts in the log do not agree (flow_id ${flowId}): ${total} USD / ${amountRaw}`);
    // The payment protocol is in the get_chain_config entry just before the order was created
    const cfg = events.slice(0, created).reverse().find((e) => e.event === "hsp.get_chain_config" && e.actor === co.actor);
    const lastQuery = events.filter((e) => e.event === "hsp.query_payment" && e.flow_id === flowId).at(-1);

    out.push({
      flowId,
      kind: start.kind as OrderKind,
      buyerActor: String(start.actor),
      payer: typeof start.payer === "string" ? start.payer : undefined,
      productId: typeof start.product_id === "string" ? start.product_id : undefined,
      iouId: start.iou_id !== undefined && start.iou_id !== null ? BigInt(start.iou_id) : undefined,
      order: {
        flowId,
        paymentRequestId: String(co.payment_request_id),
        amountRaw,
        payTo: String(co.args.pay_to),
        merchantName: String(co.args.merchant_name),
        mode: co.hsp,
        network: String(x402.network),
        chainId: Number(x402.chain_id),
        token: String(x402.contract_address),
        tokenSymbol: String(x402.coin),
        protocol: String(cfg?.protocol ?? "eip3009"),
        paymentUrl: typeof co.response?.payment_url === "string" ? co.response.payment_url : undefined,
        expiresAt: typeof contents.cart_expiry === "string" ? contents.cart_expiry : undefined,
      },
      waitState: lastQuery ? { last: String(lastQuery.status), lastGood: lastQuery.response as Json } : { last: "" },
    });
  }
  return out;
}

/** Hands the found payments to the seller and waits until each is finalized and recorded on the ledger. Returns the number of payments resumed */
export async function recoverPending(w: World, pending: PendingFromLog[], source = "a previous run"): Promise<number> {
  let adopted = 0;
  for (const p of pending) {
    const seller = [w.conservative, w.aggressive].find((s) => sameAddr(s.address, p.order.payTo));
    if (!seller) throw new Error(`flow_id ${p.flowId}: pay-to address ${p.order.payTo} is not a seller in this run.`);
    const ref = seller === w.conservative ? w.refs.conservative : w.refs.aggressive;
    const buyer = [w.A, w.B].find((b) => (p.payer ? sameAddr(b.address, p.payer) : b.actor === p.buyerActor));
    if (!buyer) throw new Error(`flow_id ${p.flowId}: cannot find the agent that paid (${p.payer ?? p.buyerActor}).`);
    if (p.order.mode !== w.hsp.mode) throw new Error(`flow_id ${p.flowId}: this payment belongs to an HSP ${p.order.mode} run. The current run is ${w.hsp.mode}.`);

    const payRef = paymentRefOf(p.order.mode, p.flowId);
    const used = (await w.ledger.pub.readContract({
      address: w.ledger.address,
      abi: ledgerAbi,
      functionName: "usedPaymentRef",
      args: [payRef.hash],
    } as any)) as boolean;
    if (used) {
      log("env", "recover.skip", `flow_id ${p.flowId}: this payment is already recorded on the ledger. Skipping`, { flow_id: p.flowId, payment_ref_raw: payRef.raw });
      continue;
    }

    let productId = p.productId;
    if (p.kind === "prepaid" && !productId) {
      // Older logs have no product name. Only when exactly one product has that price is it taken to be that product
      const same = seller.cfg.products.filter((x) => x.priceRaw === p.order.amountRaw);
      if (same.length !== 1) throw new Error(`flow_id ${p.flowId}: the log has no product name, and the price does not single out one product either.`);
      productId = same[0]!.id;
    }

    log(
      "env",
      "recover.adopt",
      `Resuming a payment submitted in ${source} (not paying again): ${buyer.cfg.name} → ${seller.name} ${formatUsdc(p.order.amountRaw)} USDC, flow_id ${p.flowId}` +
        `, last status seen ${p.waitState.last || "none"}`,
      {
        hsp: p.order.mode,
        flow_id: p.flowId,
        payment_request_id: p.order.paymentRequestId,
        kind: p.kind,
        buyer: buyer.address,
        seller: seller.address,
        amount_raw: p.order.amountRaw,
        last_status: p.waitState.last || null,
        source,
      },
    );
    seller.restoreOrder({ kind: p.kind, order: p.order, payer: buyer.address as Address, productId, iouId: p.iouId, waitState: p.waitState });
    await buyer.resumePayment(ref, p.kind, p.flowId);
    adopted++;
  }
  return adopted;
}

/** Finds the unrecorded payments in a run log file and resumes them */
export async function recoverPayments(w: World, logFile: string): Promise<number> {
  const pending = pendingPaymentsFromLog(readFileSync(logFile, "utf8").split("\n"));
  if (pending.length === 0) {
    log("env", "recover.none", `No payment to resume in ${logFile} (every submitted payment is recorded)`, { source: logFile });
    return 0;
  }
  return recoverPending(w, pending, logFile);
}
