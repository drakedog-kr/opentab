/** 장면 3: A가 후불 요청 → 두 판매자가 서로 다른 조건 제시 → 보수형에 2 USDC 외상. */
import { banner } from "../agents/src/log.js";
import { USDC } from "../agents/src/policy.js";
import { BASIC, isMain, runStandalone, type World } from "./lib/world.js";

export async function scene3(w: World) {
  banner("장면 3: 이력 있는 A에게 두 판매자가 각자 기준으로 다른 조건을 제시한다");
  const q1 = await w.A.requestCredit(w.refs.conservative, "basic");
  w.expectDecision(q1, { kind: "approve", limit: 4n * USDC, termDays: 3 });
  const q2 = await w.A.requestCredit(w.refs.aggressive, "basic");
  w.expectDecision(q2, { kind: "approve", limit: 6n * USDC, termDays: 7 });

  await w.A.acceptCredit(w.refs.conservative, q1);
  await w.expectScore(w.A, { seller: 650, outstanding: BASIC });
  await w.expectScore(w.B, { seller: 500 });
}

if (isMain(import.meta.url)) await runStandalone("scene3", scene3);
