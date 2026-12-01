/**
 * 장면을 연속으로 실행한다.
 *
 *   npm run demo                 # 사전 준비 + 장면 1~5
 *   npm run demo -- --scenes=1,3,4
 *   DEMO_PAUSE=1 npm run demo    # 장면 사이에서 Enter를 기다린다 (영상 녹화용)
 *
 * LEDGER_RPC_URL이 비어 있으면 anvil을 띄워서 돌린다. HSP_MODE=mock이면 결제는 모의 실행이다.
 */
import { createInterface } from "node:readline/promises";
import { scene1 } from "./scene1.js";
import { scene2 } from "./scene2.js";
import { scene3 } from "./scene3.js";
import { scene4 } from "./scene4.js";
import { scene5 } from "./scene5.js";
import { seed } from "./seed.js";
import { createWorld, type World } from "./lib/world.js";

const SCENES: Record<string, (w: World) => Promise<void>> = { "1": scene1, "2": scene2, "3": scene3, "4": scene4, "5": scene5 };

const arg = process.argv.find((a) => a.startsWith("--scenes="));
const picked = arg ? arg.slice("--scenes=".length).split(",") : Object.keys(SCENES);

/** DEMO_PAUSE=1이면 장면 사이에서 Enter를 기다린다 (영상 녹화용) */
async function pause(next: string) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  await rl.question(`\n[Enter] ${next} 시작 `);
  rl.close();
}

const started = Date.now();
const w = await createWorld({ name: "demo", fresh: true });
try {
  await seed(w);
  for (const id of picked) {
    const fn = SCENES[id];
    if (!fn) throw new Error(`없는 장면: ${id}`);
    if (process.env.DEMO_PAUSE === "1") await pause(`장면 ${id}`);
    await fn(w);
    await w.summary(`장면 ${id} 후`);
  }
  console.log(`\n데모 완료 (${((Date.now() - started) / 1000).toFixed(1)}초). 모든 확인 항목이 기대값과 일치했습니다.`);
} catch (e) {
  console.error(`\n데모 실패: ${(e as Error).message}`);
  process.exitCode = 1;
} finally {
  await w.close();
}
