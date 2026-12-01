/**
 * Scene 4: A asks Aggressive for the Premium report (5 USDC) on credit → counting the IOU owed to the other seller, only up to 4 USDC is offered
 * → A repays Conservative (1 HSP payment). Result: A at 700 points.
 */
import { banner, log } from "../agents/src/log.js";
import { sameAddr } from "../agents/src/ledger.js";
import { USDC, formatUsdc } from "../agents/src/policy.js";
import { isMain, runStandalone, type World } from "./lib/world.js";

export async function scene4(w: World) {
  banner("Scene 4: The credit limit is judged against the total outstanding balance. Then an on-time repayment");
  const q = await w.A.requestCredit(w.refs.aggressive, "premium");
  w.expectDecision(q, { kind: "reduced", offered: 4n * USDC, limit: 6n * USDC, outstanding: 2n * USDC });
  if (q.decision.kind === "reduced") {
    log(w.A.actor, "buyer.decline", `The reduced offer of ${formatUsdc(q.decision.offered)} USDC is below the Premium report price of ${formatUsdc(BigInt(q.priceRaw))} USDC, so it is not accepted. The existing IOU is repaid first`, {
      offered_raw: q.decision.offered,
      price_raw: q.priceRaw,
    });
  }

  const open = (await w.ledger.allIOUs()).find(
    (i) => i.status === "Open" && sameAddr(i.buyer, w.A.address) && sameAddr(i.creditor, w.conservative.address),
  );
  if (!open) throw new Error("A has no unpaid IOU owed to Conservative. Run scene 3 first.");
  await w.A.repay(w.refs.conservative, open.id);

  await w.expectScore(w.A, { seller: 700, outstanding: 0n });
  await w.expectScore(w.B, { seller: 500 });
}

if (isMain(import.meta.url)) await runStandalone("scene4", scene4);
