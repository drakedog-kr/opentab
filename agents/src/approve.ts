/**
 * Gets human approval before signing and before submitting (terminal prompt).
 * Auto-approval (AUTO_APPROVE=1) is allowed only in mock mode.
 */
import { spawn } from "node:child_process";
import { createInterface } from "node:readline/promises";

export type ApproveFn = (title: string, details: Record<string, string>) => Promise<boolean>;

export function makeApprover(hspMode: "live" | "mock"): ApproveFn {
  const auto = process.env.AUTO_APPROVE === "1";
  if (auto && hspMode !== "mock") {
    throw new Error("AUTO_APPROVE=1 can only be used with HSP_MODE=mock. In live mode a human must approve.");
  }
  return async (title, details) => {
    const lines = Object.entries(details).map(([k, v]) => `    ${k}: ${v}`);
    const quiet = process.env.LOG_QUIET === "1";
    if (!quiet) console.log(`\n  ? Approval needed: ${title}\n${lines.join("\n")}`);
    if (auto) {
      if (!quiet) console.log("    -> auto-approved (mock mode)");
      return true;
    }
    if (hspMode === "live") notifyHuman(title);
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      for (;;) {
        const ans = (await rl.question("    Approve? [y/N] ")).trim().toLowerCase();
        if (ans === "y" || ans === "yes") return true;
        if (ans === "" || ans === "n" || ans === "no") return false;
        // A mistyped answer (for example with the keyboard in another input language) is asked again.
        // It never approves, and it does not cancel a run that has payments in flight.
        console.log(`    "${ans}" is neither y nor n. Please answer again.`);
      }
    } finally {
      rl.close();
    }
  };
}

/** The human may be away. Signals that approval is needed with the terminal bell and (on macOS) a notification. Failures are ignored. */
function notifyHuman(title: string) {
  process.stdout.write("\x07");
  if (process.platform !== "darwin") return;
  try {
    const script = `display notification ${JSON.stringify(`Approval needed in the terminal: ${title}`)} with title "OpenTab demo" sound name "Glass"`;
    spawn("osascript", ["-e", script], { stdio: "ignore", detached: true }).on("error", () => undefined).unref();
  } catch {
    /* The notification is only a nice-to-have */
  }
}
