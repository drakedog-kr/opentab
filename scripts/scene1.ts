/** 장면 1: 이력이 없는 B가 후불을 요청 → 두 판매자 거절 → 보수형에 선불 (HSP 1건). 결과: B 500점. */
import { banner } from "../agents/src/log.js";
import { isMain, runStandalone, type World } from "./lib/world.js";

export async function scene1(w: World) {
  banner("장면 1: 이력 없는 B의 후불 요청은 거절된다. 선불로 시작한다");
  const q1 = await w.B.requestCredit(w.refs.conservative, "basic");
  w.expectDecision(q1, { kind: "reject_score", score: 400 });
  const q2 = await w.B.requestCredit(w.refs.aggressive, "basic");
  w.expectDecision(q2, { kind: "reject_score", score: 400 });

  await w.B.prepay(w.refs.conservative, "basic");
  await w.expectScore(w.A, { seller: 650 });
  await w.expectScore(w.B, { seller: 500 });
}

if (isMain(import.meta.url)) await runStandalone("scene1", scene1);
