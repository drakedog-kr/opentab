/**
 * Receipts kept in the run logs.
 *
 * A receipt is the text behind a paymentRef on the ledger: "hsp:<mode>:<flow_id>". An agent's memory does not
 * outlive its process, so the receipts of earlier runs are read back from runs/*.jsonl.
 * A receipt proves nothing by being presented: which payment it stands for is decided by HSP's own record
 * (payer, recipient, amount, finality), which the seller looks up. So the receipts found here are simply pooled.
 * The receipts of the published live runs are also kept in docs/live-receipts.txt, because runs/ is not in the repository.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";

/** Receipts of the live payments on the published ledgers. Tracked in the repository; the run logs are not. */
export const PUBLISHED_RECEIPTS = path.join("docs", "live-receipts.txt");

/** Every paymentRef source string in the published file: the receipts, and the fake seller's strings that have no payment behind them. */
export function publishedRefSources(file = PUBLISHED_RECEIPTS): string[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("#"));
}

export function publishedReceipts(file = PUBLISHED_RECEIPTS): string[] {
  return publishedRefSources(file).filter((l) => /^hsp:(live|mock):[0-9a-zA-Z-]+$/.test(l));
}

export function receiptsFromLogs(dir = "runs"): string[] {
  const found = new Set<string>(publishedReceipts());
  if (!existsSync(dir)) return [...found];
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
