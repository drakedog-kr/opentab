/** Seed: A makes 2 prepayments to Conservative and 1 to Aggressive (3 HSP payments). Result: A at 650 points. */
import { banner } from "../agents/src/log.js";
import { isMain, runStandalone, type World } from "./lib/world.js";

export async function seed(w: World) {
  banner("Seed: A builds a history with 3 prepayments (2 to Conservative, 1 to Aggressive)");
  // The three are approved and submitted in turn, then their finality is awaited together (live HSP takes time to finalize)
  const pending = [
    await w.A.startPrepay(w.refs.conservative, "basic"),
    await w.A.startPrepay(w.refs.conservative, "basic"),
    await w.A.startPrepay(w.refs.aggressive, "basic"),
  ];
  await Promise.all(pending.map((p) => w.A.finishPayment(p)));
  await w.expectScore(w.A, { seller: 650 });
  await w.expectScore(w.B, { seller: 400 });
}

if (isMain(import.meta.url)) await runStandalone("seed", seed);
