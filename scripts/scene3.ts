/** Scene 3: A asks to pay later → the two sellers offer different terms → A opens a 2 USDC IOU with Conservative. */
import { banner } from "../agents/src/log.js";
import { USDC } from "../agents/src/policy.js";
import { BASIC, isMain, runStandalone, type World } from "./lib/world.js";

export async function scene3(w: World) {
  banner("Scene 3: A has a history. The two sellers each apply their own criteria and offer different terms");
  const q1 = await w.A.requestCredit(w.refs.conservative, "basic");
  w.expectDecision(q1, { kind: "approve", limit: 4n * USDC, termDays: 3 });
  const q2 = await w.A.requestCredit(w.refs.aggressive, "basic");
  w.expectDecision(q2, { kind: "approve", limit: 6n * USDC, termDays: 7 });

  await w.A.acceptCredit(w.refs.conservative, q1);
  await w.expectScore(w.A, { seller: 650, outstanding: BASIC });
  await w.expectScore(w.B, { seller: 500 });
}

if (isMain(import.meta.url)) await runStandalone("scene3", scene3);
