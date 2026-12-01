/**
 * 장면을 연속으로 실행한다.
 *
 *   npm run demo                      # 사전 준비 + 장면 1~5
 *   npm run demo -- --scenes=seed,1,3,4
 *   npm run demo -- --scenes=4,5      # 같은 장부에서 장면 4부터 이어 하기
 *   npm run demo -- --recover=runs/<앞선 실행>.jsonl --scenes=2,3,4,5
 *                                     # 앞선 실행에서 제출됐지만 기록되지 못한 결제를 이어받고(다시 내지 않음) 계속하기
 *   DEMO_PAUSE=1 npm run demo    # 장면 사이에서 Enter를 기다린다 (영상 녹화용)
 *
 * LEDGER_RPC_URL이 비어 있으면 anvil을 띄워서 돌린다. HSP_MODE=mock이면 결제는 모의 실행이다.
 */
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { scene1 } from "./scene1.js";
import { scene2 } from "./scene2.js";
import { scene3 } from "./scene3.js";
import { scene4 } from "./scene4.js";
import { scene5 } from "./scene5.js";
import { seed } from "./seed.js";
import { log } from "../agents/src/log.js";
import { pendingPaymentsFromLog, recoverPayments } from "./lib/recover.js";
import { createWorld, type World } from "./lib/world.js";

const SCENES: Record<string, (w: World) => Promise<void>> = { seed, "1": scene1, "2": scene2, "3": scene3, "4": scene4, "5": scene5 };

const arg = process.argv.find((a) => a.startsWith("--scenes="));
const ALL = ["seed", "1", "2", "3", "4", "5"]; // 실행 순서
const picked = arg ? arg.slice("--scenes=".length).split(",").filter(Boolean) : ALL;
const recoverFrom = process.argv.find((a) => a.startsWith("--recover="))?.slice("--recover=".length);

/** DEMO_PAUSE=1이면 장면 사이에서 Enter를 기다린다 (영상 녹화용) */
async function pause(next: string) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  await rl.question(`\n[Enter] ${next} 시작 `);
  rl.close();
}

const started = Date.now();
const done: string[] = [];
// 중간부터 이어 할 때는 이미 기록이 있는 장부를 그대로 쓴다
const w = await createWorld({ name: "demo", fresh: picked[0] === "seed" });
try {
  if (recoverFrom) {
    log("환경", "demo.step", `앞선 실행(${recoverFrom})의 결제 이어받기 시작`, { step: "recover", source: recoverFrom });
    const n = await recoverPayments(w, recoverFrom);
    if (n > 0) await w.summary("결제 이어받기 후");
  }
  for (const id of picked) {
    const fn = SCENES[id];
    if (!fn) throw new Error(`없는 장면: ${id} (seed, 1, 2, 3, 4, 5 중에서 고른다)`);
    const label = id === "seed" ? "사전 준비" : `장면 ${id}`;
    if (process.env.DEMO_PAUSE === "1") await pause(label);
    log("환경", "demo.step", `${label} 시작`, { step: id });
    await fn(w);
    await w.summary(`${label} 후`);
    done.push(id);
  }
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  log("환경", "demo.done", `데모 완료 (${seconds}초). 모든 확인 항목이 기대값과 일치`, { steps: done, seconds: Number(seconds) });
  console.log(`\n데모 완료 (${seconds}초). 모든 확인 항목이 기대값과 일치했습니다.`);
} catch (e) {
  const rest = picked.slice(done.length);
  log("환경", "demo.failed", `데모 실패: ${(e as Error).message}`, { done, remaining: rest, error: (e as Error).message });
  console.error(`\n데모 실패: ${(e as Error).message}`);
  // 제출까지 끝난 결제가 기록되지 못한 채 멈췄으면, 다시 내지 않고 이어받는 방법을 알려 준다
  let pending: string[] = [];
  try {
    pending = pendingPaymentsFromLog(readFileSync(w.logFile, "utf8").split("\n")).map((p) => p.flowId);
  } catch {
    // 로그를 읽지 못하면 기본 안내만 한다
  }
  if (pending.length > 0) {
    console.error(`제출됐지만 장부에 기록되지 않은 결제가 있습니다: ${pending.join(", ")}`);
    console.error(
      `끝난 단계: ${done.join(", ") || "없음"}. 그 결제를 다시 내지 않고 이어받으려면 같은 환경 변수로:\n` +
        `  npm run demo -- --recover=${w.logFile} --scenes=${rest.slice(1).join(",")}\n` +
        `(멈춘 단계 ${rest[0]}에서 결제 뒤에 남은 확인 항목은 건너뜁니다)`,
    );
  } else {
    console.error(`끝난 단계: ${done.join(", ") || "없음"}. 이어 하려면 같은 환경 변수로: npm run demo -- --scenes=${rest.join(",")}`);
  }
  process.exitCode = 1;
} finally {
  await w.close();
}
