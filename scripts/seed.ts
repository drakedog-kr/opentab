/** 사전 준비: A가 보수형에 2건, 공격형에 1건 선불 (HSP 3건). 결과: A 650점. */
import { banner } from "../agents/src/log.js";
import { isMain, runStandalone, type World } from "./lib/world.js";

export async function seed(w: World) {
  banner("사전 준비: A가 선불 3건으로 이력을 쌓는다 (보수형 2, 공격형 1)");
  await w.A.prepay(w.refs.conservative, "basic");
  await w.A.prepay(w.refs.conservative, "basic");
  await w.A.prepay(w.refs.aggressive, "basic");
  await w.expectScore(w.A, { seller: 650 });
  await w.expectScore(w.B, { seller: 400 });
}

if (isMain(import.meta.url)) await runStandalone("seed", seed);
