/**
 * Scene 5: B opens a 2 USDC IOU with Conservative on A's guarantee → the term and the grace period pass → default → A makes the guarantor payment (1 HSP payment).
 * Result: B at 200 points, A at 620 points. A loses eligibility with Conservative and keeps it with Aggressive.
 */
import { banner } from "../agents/src/log.js";
import { USDC } from "../agents/src/policy.js";
import { BASIC, isMain, runStandalone, type World } from "./lib/world.js";

export async function scene5(w: World) {
  banner("Scene 5: Credit is given on a guarantee, and on default the guarantor pays the debt");
  const q0 = await w.B.requestCredit(w.refs.conservative, "basic");
  w.expectDecision(q0, { kind: "reject_score", score: 500 });

  const guarantor = w.A.ref();
  const q = await w.B.requestCredit(w.refs.conservative, "basic", guarantor);
  w.expectDecision(q, {
    kind: "guarantee_approve",
    score: 500,
    guarantorScore: 700,
    guarantorLimit: 4n * USDC,
    guarantorAvailable: 2n * USDC,
    termDays: 1,
  });
  const credit = await w.B.acceptCredit(w.refs.conservative, q, guarantor);
  await w.expectScore(w.A, { seller: 700, outstanding: BASIC });
  await w.expectScore(w.B, { seller: 450, outstanding: BASIC });
  await w.summary("Scene 5, after the IOU is opened");

  // B does not repay. The term (1 day) and the grace period (1 day) pass.
  await w.passDays(2);
  const swept = await w.conservative.sweep();
  if (!swept.defaulted.includes(BigInt(credit.iouId))) throw new Error(`IOU #${credit.iouId} was not marked as defaulted.`);
  // Wait until guarantor A has received the claim and finished the guarantor payment
  await w.A.whenIdle();

  await w.expectScore(w.B, { seller: 200, all: 400, outstanding: 0n });
  await w.expectScore(w.A, { seller: 620, outstanding: 0n });

  // Afterwards: A loses eligibility with Conservative and keeps it with Aggressive. B, with a default on record, can only prepay.
  w.expectDecision(await w.A.requestCredit(w.refs.conservative, "basic"), { kind: "reject_score", score: 620 });
  w.expectDecision(await w.A.requestCredit(w.refs.aggressive, "basic"), { kind: "approve", score: 620, limit: 8n * USDC, termDays: 7 });
  w.expectDecision(await w.B.requestCredit(w.refs.aggressive, "basic"), { kind: "reject_default", score: 200 });
}

if (isMain(import.meta.url)) await runStandalone("scene5", scene5);
