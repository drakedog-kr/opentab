/** 사전 준비: A가 보수형에 2건, 공격형에 1건 선불 (HSP 3건). 결과: A 650점. */
import { banner } from "../agents/src/log.js";
import { isMain, runStandalone, type World } from "./lib/world.js";

export async function seed(w: World) {
  banner("사전 준비: A가 선불 3건으로 이력을 쌓는다 (보수형 2, 공격형 1)");
  // 세 건을 차례로 승인·제출한 뒤, 확정은 함께 기다린다 (실제 HSP는 확정에 시간이 걸린다)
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
