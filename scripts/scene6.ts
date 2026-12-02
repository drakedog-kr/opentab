/**
 * Scene 6 (not part of the default run; mock HSP only): a trusted creditor's wallet writes a payment that never happened.
 *
 * The Conservative seller is on the Aggressive seller's trust list. Its wallet records a 1,000 USDC prepayment for A
 * with no HSP payment behind it (a colluding creditor, or a stolen key). The contract takes the creditor's word:
 * A's total paid rises by 1,000 USDC, and the Aggressive seller's credit limit, which is the total paid, would rise with it.
 * Result: with payment proofs the record has no HSP payment to show for it, so it is left out. Score and limit do not change.
 *
 *   npm run demo -- --scenes=seed,6
 *   npm run demo -- --scenes=seed,1,2,3,4,5,6
 */
import { keccak256, toHex } from "viem";
import { banner, log } from "../agents/src/log.js";
import { AGGRESSIVE, USDC, creditLimit, formatUsdc } from "../agents/src/policy.js";
import { short } from "../agents/src/seller.js";
import { isMain, runStandalone, type World } from "./lib/world.js";

export const FAKE_AMOUNT = 1_000n * USDC;

export async function scene6(w: World) {
  if (w.hsp.mode !== "mock") {
    throw new Error("Scene 6 writes a false payment record to the ledger. It runs with mock HSP only, so that a ledger of live payments stays clean.");
  }
  banner("Scene 6: A record a trusted creditor wrote with no HSP payment behind it does not raise the credit limit");

  const before = await w.A.requestCredit(w.refs.aggressive, "basic");
  if (before.decision.kind !== "approve" && before.decision.kind !== "reduced") {
    throw new Error(`A does not qualify for credit at the Aggressive seller (${before.decision.kind}). Run the seed first.`);
  }
  const statsBefore = await w.ledger.statsOf(w.A.address, w.trusted);

  // A made-up reference. No order was created and no payment went through HSP.
  const raw = `fake:trusted-creditor-no-hsp-payment:${w.conservative.address}:${Date.now()}`;
  const tx = await w.conservative.writer.recordPrepaid(w.A.address, FAKE_AMOUNT, keccak256(toHex(raw)));
  log(
    "Trusted creditor (misused)",
    "abuse.recordPrepaid",
    `The Conservative seller's wallet records a completed payment of ${formatUsdc(FAKE_AMOUNT)} USDC for ${short(w.A.address)} (A). A false record: no HSP payment exists`,
    { buyer: w.A.address, creditor: w.conservative.address, amount_raw: FAKE_AMOUNT, payment_ref_raw: raw, hsp: "none", tx },
  );

  // What the contract now says, and what a seller that took it at its word would offer
  const statsAfter = await w.ledger.statsOf(w.A.address, w.trusted);
  const rose = statsAfter.paidTotal - statsBefore.paidTotal;
  const naiveLimit = creditLimit(AGGRESSIVE, statsAfter);
  log(
    "check",
    rose === FAKE_AMOUNT ? "check.ok" : "check.fail",
    `${rose === FAKE_AMOUNT ? "✔ match" : "✘ mismatch"} On the contract, A's total paid rose by ${formatUsdc(rose)} USDC (expected ${formatUsdc(FAKE_AMOUNT)}). ` +
      `Taken at its word, the Aggressive credit limit would be ${formatUsdc(naiveLimit)} USDC`,
    { paid_total_before: statsBefore.paidTotal, paid_total_after: statsAfter.paidTotal, naive_limit: naiveLimit },
  );
  if (rose !== FAKE_AMOUNT) throw new Error("The false record was not written as expected.");

  // The seller checks the record against HSP. Nothing vouches for it, so the offer is the same as before.
  const after = await w.A.requestCredit(w.refs.aggressive, "basic");
  w.expectDecision(after, { kind: before.decision.kind, score: before.decision.score, limit: before.decision.limit });
}

if (isMain(import.meta.url)) await runStandalone("scene6", scene6);
