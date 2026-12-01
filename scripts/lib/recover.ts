/**
 * 앞선 실행에서 제출까지 끝났지만 장부에 기록되지 못한 결제를 이어받는다.
 *
 * 판매자의 주문 기록은 메모리에만 있어서, 결제가 제출된 뒤 프로세스가 끝나면(오류, 중단) 사라진다.
 * 여기서는 그 실행의 로그(JSONL)에서 주문을 다시 읽어 판매자에게 넘겨준다.
 *
 * - 결제를 다시 내지 않는다. 새로 서명하거나 제출하는 것이 없다.
 * - 확정 확인과 장부 기록은 판매자가 평소와 같은 방법으로 한다 (settle). 로그의 내용만 믿고 기록하지 않는다.
 * - 이미 장부에 기록된 결제(같은 paymentRef)는 건너뛴다.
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

/** 로그에서 찾은, 제출됐지만 기록되지 않은 결제 */
export interface PendingFromLog {
  flowId: string;
  kind: OrderKind;
  /** 결제를 낸 에이전트의 로그 이름 (예: "구매자:B") */
  buyerActor: string;
  payer?: string;
  productId?: string;
  iouId?: bigint;
  order: Order;
  /** 앞선 실행에서 query_payment로 마지막으로 본 상태 */
  waitState: WaitState;
}

type Ev = Record<string, any>;

/** 실행 로그(JSONL의 줄들)에서 제출됐지만 장부에 기록되지 않은 결제를 찾는다 */
export function pendingPaymentsFromLog(lines: string[]): PendingFromLog[] {
  const events: Ev[] = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      // 로그가 아닌 줄은 건너뛴다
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
    if (created < 0 || !start) throw new Error(`로그에 flow_id ${flowId}의 주문 생성이나 결제 시작 기록이 없습니다.`);
    const co = events[created]!;
    const contents = co.args?.cart_mandate?.contents;
    const x402 = contents?.payment_request?.method_data?.[0]?.data;
    const total = contents?.payment_request?.details?.total?.amount?.value;
    if (!x402 || typeof total !== "string") throw new Error(`로그의 주문 생성 기록을 읽을 수 없습니다 (flow_id ${flowId}).`);
    const amountRaw = BigInt(start.amount_raw);
    if (usdString(amountRaw) !== total) throw new Error(`로그의 주문 금액이 서로 다릅니다 (flow_id ${flowId}): ${total} USD / ${amountRaw}`);
    // 결제 방식은 주문을 만들기 직전의 get_chain_config 기록에 있다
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

/** 찾은 결제를 판매자에게 넘겨주고, 확정되어 장부에 기록될 때까지 기다린다. 이어받은 건수를 돌려준다 */
export async function recoverPending(w: World, pending: PendingFromLog[], source = "앞선 실행"): Promise<number> {
  let adopted = 0;
  for (const p of pending) {
    const seller = [w.conservative, w.aggressive].find((s) => sameAddr(s.address, p.order.payTo));
    if (!seller) throw new Error(`flow_id ${p.flowId}: 수취 주소 ${p.order.payTo}는 이 실행의 판매자가 아닙니다.`);
    const ref = seller === w.conservative ? w.refs.conservative : w.refs.aggressive;
    const buyer = [w.A, w.B].find((b) => (p.payer ? sameAddr(b.address, p.payer) : b.actor === p.buyerActor));
    if (!buyer) throw new Error(`flow_id ${p.flowId}: 결제한 에이전트(${p.payer ?? p.buyerActor})를 찾을 수 없습니다.`);
    if (p.order.mode !== w.hsp.mode) throw new Error(`flow_id ${p.flowId}: 이 결제는 HSP ${p.order.mode} 실행의 것입니다. 지금은 ${w.hsp.mode}입니다.`);

    const payRef = paymentRefOf(p.order.mode, p.flowId);
    const used = (await w.ledger.pub.readContract({
      address: w.ledger.address,
      abi: ledgerAbi,
      functionName: "usedPaymentRef",
      args: [payRef.hash],
    } as any)) as boolean;
    if (used) {
      log("환경", "recover.skip", `flow_id ${p.flowId}: 이미 장부에 기록된 결제입니다. 건너뜁니다`, { flow_id: p.flowId, payment_ref_raw: payRef.raw });
      continue;
    }

    let productId = p.productId;
    if (p.kind === "prepaid" && !productId) {
      // 예전 로그에는 상품 이름이 없다. 가격이 같은 상품이 하나뿐일 때만 그 상품으로 본다
      const same = seller.cfg.products.filter((x) => x.priceRaw === p.order.amountRaw);
      if (same.length !== 1) throw new Error(`flow_id ${p.flowId}: 로그에 상품 이름이 없고, 가격으로도 하나로 정해지지 않습니다.`);
      productId = same[0]!.id;
    }

    log(
      "환경",
      "recover.adopt",
      `${source}에서 제출된 결제를 이어받습니다 (다시 결제하지 않음): ${buyer.cfg.name} → ${seller.name} ${formatUsdc(p.order.amountRaw)} USDC, flow_id ${p.flowId}` +
        `, 마지막으로 본 상태 ${p.waitState.last || "없음"}`,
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

/** 실행 로그 파일에서 기록되지 못한 결제를 찾아 이어받는다 */
export async function recoverPayments(w: World, logFile: string): Promise<number> {
  const pending = pendingPaymentsFromLog(readFileSync(logFile, "utf8").split("\n"));
  if (pending.length === 0) {
    log("환경", "recover.none", `${logFile}에 이어받을 결제가 없습니다 (제출된 결제는 모두 기록됨)`, { source: logFile });
    return 0;
  }
  return recoverPending(w, pending, logFile);
}
