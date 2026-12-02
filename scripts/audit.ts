/**
 * Read-only audit: checks every payment on a ledger against HSP's own record of it.
 *
 *   LEDGER_RPC_URL=... LEDGER_ADDRESS=... npm run audit
 *
 * For each prepayment, repayment and guarantor payment on the ledger it finds the receipt (the text behind the
 * paymentRef, kept in runs/*.jsonl and, for the published live runs, in docs/live-receipts.txt), asks HSP for the
 * payment with that flow_id, and compares payer, recipient,
 * amount and finality. Nothing is written, no key is used and no payment is made.
 *
 * Live receipts are checked against the HSP gateway. Mock receipts are checked against the mock's kept state
 * (runs/mock-hsp-flows.jsonl) when it exists; a mock payment of a process that kept no state cannot be checked.
 */
import "dotenv/config";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Address, Hex } from "viem";
import { DEFAULT_HSP_GATEWAY_URL, MockHspClient, gatewayPaymentFetcher } from "../agents/src/hsp/index.js";
import { Ledger, type PaymentRecord } from "../agents/src/ledger.js";
import { jsonSafe } from "../agents/src/log.js";
import { formatUsdc } from "../agents/src/policy.js";
import { ProofVerifier, refOfReceipt } from "../agents/src/proofs.js";
import { receiptsFromLogs } from "./lib/receipts.js";

const rpcUrl = process.env.LEDGER_RPC_URL?.trim();
const address = process.env.LEDGER_ADDRESS?.trim();
if (!rpcUrl || !address) {
  console.error("Set LEDGER_RPC_URL and LEDGER_ADDRESS (the ledger to audit).");
  process.exit(1);
}

const ledger = await Ledger.connect(rpcUrl, address as Address);
const receipts = receiptsFromLogs();
const modeOf = new Map(receipts.map((r) => [refOfReceipt(r), r.startsWith("hsp:live:") ? "live" : "mock"] as const));

const mock = new MockHspClient({ stateFile: path.join("runs", "mock-hsp-flows.jsonl") });
const verifiers = {
  live: new ProofVerifier("live", gatewayPaymentFetcher(process.env.HSP_GATEWAY_URL?.trim() || DEFAULT_HSP_GATEWAY_URL)),
  mock: new ProofVerifier("mock", async (flowId) => mock.gatewayRecord(flowId)),
};
verifiers.live.addReceipts(receipts);
verifiers.mock.addReceipts(receipts);

// Prepayments and repayments, plus guarantor payments (the payer there is the guarantor)
type Row = PaymentRecord | (Omit<PaymentRecord, "kind"> & { kind: "guarantor payment" });
const rows: Row[] = [...(await ledger.paymentRecords())];
for (const l of await ledger.events()) {
  if (l.eventName !== "GuarantorPaid") continue;
  rows.push({
    kind: "guarantor payment",
    buyer: l.args.guarantor as Address,
    creditor: l.args.creditor as Address,
    amountRaw: l.args.amount as bigint,
    onTime: true,
    paymentRef: l.args.paymentRef as Hex,
    iouId: l.args.iouId as bigint,
    tx: l.transactionHash as Hex,
    block: l.blockNumber as bigint,
  });
}
rows.sort((a, b) => (a.block < b.block ? -1 : a.block > b.block ? 1 : 0));

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
console.log(`\nAudit of ledger ${ledger.address} (${ledger.chain.name}). ${rows.length} payment record${rows.length === 1 ? "" : "s"}, ${receipts.length} receipt${receipts.length === 1 ? "" : "s"} known (docs/live-receipts.txt and runs/)\n`);

const out: unknown[] = [];
let verified = 0;
for (const [i, r] of rows.entries()) {
  const mode = modeOf.get(r.paymentRef.toLowerCase() as Hex);
  const check = mode ? await verifiers[mode].check(r as PaymentRecord) : { ok: false, reason: "no receipt for this record: no HSP payment is known for it", flowId: undefined };
  if (check.ok) verified++;
  const what = `${r.kind}${r.iouId !== undefined ? ` (IOU #${r.iouId})` : ""}`;
  console.log(
    `${String(i + 1).padStart(2)}. ${what.padEnd(28)} ${short(r.buyer)} → ${short(r.creditor)}  ${formatUsdc(r.amountRaw).padStart(8)} USDC  ` +
      (check.ok ? `VERIFIED against HSP ${mode} (flow_id ${check.flowId})` : `NOT VERIFIED: ${check.reason}`),
  );
  out.push({ kind: r.kind, payer: r.buyer, creditor: r.creditor, amount_raw: r.amountRaw, payment_ref: r.paymentRef, ledger_tx: r.tx, hsp: mode ?? "none", verified: check.ok, flow_id: check.flowId ?? null, reason: check.reason ?? null });
}
console.log(`\n${verified} of ${rows.length} verified against HSP; ${rows.length - verified} not verified.`);

mkdirSync("runs", { recursive: true });
const file = path.join("runs", `audit-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
writeFileSync(file, JSON.stringify({ ledger: ledger.address, chain_id: ledger.chainId, checked_at: new Date().toISOString(), verified, total: rows.length, records: out }, jsonSafe, 2));
console.log(`Record: ${file}`);
