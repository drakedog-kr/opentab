/** Scene 1: B, with no history, asks to pay later → both sellers reject → B prepays Conservative (1 HSP payment). Result: B at 500 points. */
import { banner } from "../agents/src/log.js";
import { isMain, runStandalone, type World } from "./lib/world.js";

export async function scene1(w: World) {
  banner("Scene 1: B has no history, so its pay-later request is rejected. It starts with a prepayment");
  const q1 = await w.B.requestCredit(w.refs.conservative, "basic");
  w.expectDecision(q1, { kind: "reject_score", score: 400 });
  const q2 = await w.B.requestCredit(w.refs.aggressive, "basic");
  w.expectDecision(q2, { kind: "reject_score", score: 400 });

  await w.B.prepay(w.refs.conservative, "basic");
  await w.expectScore(w.A, { seller: 650 });
  await w.expectScore(w.B, { seller: 500 });
}

if (isMain(import.meta.url)) await runStandalone("scene1", scene1);
