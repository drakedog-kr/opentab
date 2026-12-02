/**
 * Runs the scenes one after another.
 *
 *   npm run demo                      # seed + scenes 1 to 5
 *   npm run demo -- --scenes=seed,1,3,4
 *   npm run demo -- --scenes=4,5      # continue from scene 4 on the same ledger
 *   npm run demo -- --scenes=seed,6   # scene 6: a false record by a trusted creditor (mock HSP only, not in the default run)
 *   npm run demo -- --recover=runs/<previous run>.jsonl --scenes=2,3,4,5
 *                                     # resume the payments submitted but not recorded in a previous run (not paid again), then continue
 *   DEMO_PAUSE=1 npm run demo    # waits for Enter between scenes (for recording the video)
 *
 * If LEDGER_RPC_URL is empty, anvil is started and the run uses it. With HSP_MODE=mock, payments are mock runs.
 */
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { scene1 } from "./scene1.js";
import { scene2 } from "./scene2.js";
import { scene3 } from "./scene3.js";
import { scene4 } from "./scene4.js";
import { scene5 } from "./scene5.js";
import { scene6 } from "./scene6.js";
import { seed } from "./seed.js";
import { log } from "../agents/src/log.js";
import { pendingPaymentsFromLog, recoverPayments } from "./lib/recover.js";
import { createWorld, type World } from "./lib/world.js";

// Scene 6 (a trusted creditor writes a false record) is run only when it is named in --scenes. It needs mock HSP.
const SCENES: Record<string, (w: World) => Promise<void>> = { seed, "1": scene1, "2": scene2, "3": scene3, "4": scene4, "5": scene5, "6": scene6 };

const arg = process.argv.find((a) => a.startsWith("--scenes="));
const ALL = ["seed", "1", "2", "3", "4", "5"]; // execution order
const picked = arg ? arg.slice("--scenes=".length).split(",").filter(Boolean) : ALL;
const recoverFrom = process.argv.find((a) => a.startsWith("--recover="))?.slice("--recover=".length);

/** With DEMO_PAUSE=1, waits for Enter between scenes (for recording the video) */
async function pause(next: string) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  await rl.question(`\n[Enter] to start ${next} `);
  rl.close();
}

const started = Date.now();
const done: string[] = [];
// When continuing from the middle, the ledger that already holds records is used as it is
const w = await createWorld({ name: "demo", fresh: picked[0] === "seed" });
try {
  if (recoverFrom) {
    log("env", "demo.step", `Starting to resume payments from a previous run (${recoverFrom})`, { step: "recover", source: recoverFrom });
    const n = await recoverPayments(w, recoverFrom);
    if (n > 0) await w.summary("After resuming payments");
  }
  for (const id of picked) {
    const fn = SCENES[id];
    if (!fn) throw new Error(`Unknown scene: ${id} (choose from seed, 1, 2, 3, 4, 5)`);
    const label = id === "seed" ? "seed" : `scene ${id}`;
    if (process.env.DEMO_PAUSE === "1") await pause(label);
    log("env", "demo.step", `Starting ${label}`, { step: id });
    await fn(w);
    await w.summary(`After ${label}`);
    done.push(id);
  }
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  log("env", "demo.done", `Demo complete (${seconds} s). Every check matched its expected value`, { steps: done, seconds: Number(seconds) });
  console.log(`\nDemo complete (${seconds} s). Every check matched its expected value.`);
} catch (e) {
  const rest = picked.slice(done.length);
  log("env", "demo.failed", `Demo failed: ${(e as Error).message}`, { done, remaining: rest, error: (e as Error).message });
  console.error(`\nDemo failed: ${(e as Error).message}`);
  // If the run stopped with a submitted payment still unrecorded, explain how to resume it without paying again
  let pending: string[] = [];
  try {
    pending = pendingPaymentsFromLog(readFileSync(w.logFile, "utf8").split("\n")).map((p) => p.flowId);
  } catch {
    // If the log cannot be read, only the basic instructions are given
  }
  if (pending.length > 0) {
    console.error(`Some payments were submitted but not recorded on the ledger: ${pending.join(", ")}`);
    console.error(
      `Completed steps: ${done.join(", ") || "none"}. To resume those payments without paying again, run with the same environment variables:\n` +
        `  npm run demo -- --recover=${w.logFile} --scenes=${rest.slice(1).join(",")}\n` +
        `(the checks left after the payment in the step that stopped (${rest[0]}) are skipped)`,
    );
  } else {
    console.error(`Completed steps: ${done.join(", ") || "none"}. To continue, run with the same environment variables: npm run demo -- --scenes=${rest.join(",")}`);
  }
  process.exitCode = 1;
} finally {
  await w.close();
}
