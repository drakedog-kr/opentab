/**
 * Payment proofs: before a seller counts a payment record another creditor wrote, it checks that record against HSP.
 *
 * Why. The contract takes a creditor's word for a payment: recordPrepaid and recordRepayment do not look at any
 * payment. The trust list keeps unknown creditors out, but a trusted creditor that colludes, or whose key is
 * misused, could write a payment that never happened, with any amount, and raise a buyer's credit limit with it.
 *
 * How. A record on the ledger carries paymentRef = keccak256("hsp:<mode>:<flow_id>"). The payer holds the text
 * behind that hash: its receipt. It presents the receipt, and the seller asks HSP for the payment with that
 * flow_id. A record counts only when HSP says the payment is finalized, from this buyer, to this creditor, for
 * this amount. A record that cannot be checked is left out of the bonus and of the credit limit. Penalties are
 * never left out.
 *
 * What it does not prove. That the payment was a real sale. Two parties that really move money between them
 * through HSP still pass. The trust list and the per-creditor cap on qualifying payments remain the defence there.
 */
import { keccak256, parseUnits, toHex, type Address, type Hex } from "viem";
import { ZERO_ADDRESS, sameAddr, type PaymentRecord } from "./ledger.js";
import { MIN_AMOUNT, PER_CREDITOR_CAP, type Stats } from "./policy.js";

type Json = Record<string, unknown>;

/** Returns HSP's payment record for a flow_id (live: the gateway's payment status API; mock: the mock's own record) */
export type PaymentLookup = (flowId: string) => Promise<Json>;

export const FINALIZED = "payment-finalized";

export interface RecordCheck {
  record: PaymentRecord;
  ok: boolean;
  /** Why the record does not count. Absent when ok */
  reason?: string;
  flowId?: string;
}

/** The text a paymentRef is the hash of: "hsp:<mode>:<flow_id>" */
export const receiptOf = (mode: "live" | "mock", flowId: string) => `hsp:${mode}:${flowId}`;
export const refOfReceipt = (receipt: string) => keccak256(toHex(receipt)).toLowerCase() as Hex;

export class ProofVerifier {
  /** paymentRef -> receipt text. A receipt is only the text behind a hash, so receipts from any presenter are pooled */
  private receipts = new Map<string, string>();
  /** Records that passed. Finality does not change, so a pass is kept */
  private passed = new Map<string, RecordCheck>();

  constructor(
    /** The HSP mode this verifier accepts receipts of. A live seller does not count a mock payment */
    readonly mode: "live" | "mock",
    private lookup: PaymentLookup,
  ) {}

  addReceipts(receipts: Iterable<unknown> | undefined): void {
    for (const r of receipts ?? []) {
      if (typeof r === "string" && r.length > 0 && r.length < 300) this.receipts.set(refOfReceipt(r), r);
    }
  }

  /** Checks one ledger record against HSP */
  async check(record: PaymentRecord): Promise<RecordCheck> {
    const key = `${record.paymentRef.toLowerCase()}|${record.tx}`;
    const hit = this.passed.get(key);
    if (hit) return hit;
    const no = (reason: string, flowId?: string): RecordCheck => ({ record, ok: false, reason, flowId });

    const receipt = this.receipts.get(record.paymentRef.toLowerCase());
    if (!receipt) return no("no receipt was presented for this record");
    const m = /^hsp:(live|mock):(.+)$/.exec(receipt);
    if (!m) return no("the receipt is not an HSP payment reference");
    const [, mode, flowId] = m as unknown as [string, "live" | "mock", string];
    if (mode !== this.mode) return no(`a ${mode} HSP payment does not count in ${this.mode} mode`, flowId);

    let rec: Json;
    try {
      rec = await this.lookup(flowId);
    } catch (e) {
      return no(`HSP returned no payment record for this receipt (${(e as Error).message.split("\n")[0]})`, flowId);
    }
    if (rec.status !== FINALIZED) return no(`HSP reports the payment as ${String(rec.status)}, not ${FINALIZED}`, flowId);
    if (typeof rec.payer_address !== "string" || !sameAddr(rec.payer_address, record.buyer)) {
      return no(`HSP's payer ${String(rec.payer_address)} is not the buyer on the ledger`, flowId);
    }
    if (typeof rec.to_pay_address !== "string" || !sameAddr(rec.to_pay_address, record.creditor)) {
      return no(`HSP's recipient ${String(rec.to_pay_address)} is not the creditor on the ledger`, flowId);
    }
    let usdRaw: bigint | undefined;
    try {
      usdRaw = parseUnits(String(rec.usd_amount), 6);
    } catch {
      usdRaw = undefined;
    }
    if (usdRaw !== record.amountRaw) return no(`HSP's amount ${String(rec.usd_amount)} USD differs from the ${record.amountRaw} (raw) on the ledger`, flowId);

    const ok: RecordCheck = { record, ok: true, flowId };
    this.passed.set(key, ok);
    return ok;
  }
}

/** What one other creditor's records contribute, as the contract counts them and as the checks leave them */
export interface PairInput {
  creditor: Address;
  /** statsOf(agent, [creditor]): this pair's share of the bonus items */
  contract: Pick<Stats, "qualifiedCount" | "creditorCount" | "paidTotal" | "paidCount">;
  checks: RecordCheck[];
}

/** One on-time repayment of an IOU the agent guaranteed */
export interface GuaranteeInput {
  record: PaymentRecord;
  /** The repayment was recorded by the assessing seller itself, or passed the check */
  proven: boolean;
}

const minN = (a: number, b: number) => (a < b ? a : b);
const minB = (a: bigint, b: bigint) => (a < b ? a : b);

/**
 * The stats a seller assesses with: the contract's stats, with the bonus items of other creditors cut down to
 * what the checks support. Penalties and the outstanding balance are the contract's, untouched.
 *
 * Guarantee successes are counted more strictly than the contract counts them: the repayment must be proven,
 * the IOU must be at least MIN_AMOUNT, and one borrower counts once. Many small guaranteed IOUs for accounts the
 * guarantor controls then earn one success, not one each.
 */
export function provenStats(contract: Stats, pairs: PairInput[], guarantees: GuaranteeInput[]): Stats {
  const s: Stats = { ...contract };
  for (const p of pairs) {
    const ok = p.checks.filter((c) => c.ok).map((c) => c.record);
    const qualified = minN(PER_CREDITOR_CAP, ok.filter((r) => r.onTime && r.amountRaw >= MIN_AMOUNT).length);
    const keepQualified = minN(p.contract.qualifiedCount, qualified);
    const keepTotal = minB(p.contract.paidTotal, ok.reduce((a, r) => a + r.amountRaw, 0n));
    const keepCount = minN(p.contract.paidCount, ok.length);
    s.qualifiedCount -= p.contract.qualifiedCount - keepQualified;
    s.creditorCount -= p.contract.creditorCount - minN(p.contract.creditorCount, keepQualified > 0 ? 1 : 0);
    s.paidTotal -= p.contract.paidTotal - keepTotal;
    s.paidCount -= p.contract.paidCount - keepCount;
  }
  const borrowers = new Set(
    guarantees.filter((g) => g.proven && g.record.onTime && g.record.amountRaw >= MIN_AMOUNT).map((g) => g.record.buyer.toLowerCase()),
  );
  s.guaranteeSuccess = minN(contract.guaranteeSuccess, borrowers.size);
  return s;
}

/** On-time repayments, by trusted creditors, of IOUs the agent guaranteed */
export function guaranteedRepayments(records: PaymentRecord[], agent: Address, trusted: readonly Address[]): PaymentRecord[] {
  return records.filter(
    (r) =>
      r.kind === "repayment" &&
      r.onTime &&
      r.guarantor !== undefined &&
      !sameAddr(r.guarantor, ZERO_ADDRESS) &&
      sameAddr(r.guarantor, agent) &&
      trusted.some((t) => sameAddr(t, r.creditor)),
  );
}
