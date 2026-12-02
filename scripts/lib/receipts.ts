/**
 * Receipts kept in the run logs.
 *
 * A receipt is the text behind a paymentRef on the ledger: "hsp:<mode>:<flow_id>". An agent's memory does not
 * outlive its process, so the receipts of earlier runs are read back from runs/*.jsonl.
 * A receipt proves nothing by being presented: which payment it stands for is decided by HSP's own record
 * (payer, recipient, amount, finality), which the seller looks up. So the receipts found here are simply pooled.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";

export function receiptsFromLogs(dir = "runs"): string[] {
  const found = new Set<string>();
  if (!existsSync(dir)) return [];
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".jsonl"))) {
    for (const line of readFileSync(path.join(dir, f), "utf8").split("\n")) {
      if (!line.includes("payment_ref_raw") && !line.includes("buyer.pay_start")) continue;
      try {
        const o = JSON.parse(line);
        if (typeof o.payment_ref_raw === "string" && /^hsp:(live|mock):/.test(o.payment_ref_raw)) found.add(o.payment_ref_raw);
        if (o.event === "buyer.pay_start" && typeof o.flow_id === "string" && (o.hsp === "live" || o.hsp === "mock")) found.add(`hsp:${o.hsp}:${o.flow_id}`);
      } catch {
        /* skip a broken line */
      }
    }
  }
  return [...found];
}
