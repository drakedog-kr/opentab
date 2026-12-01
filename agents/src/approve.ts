/**
 * 서명 전과 제출 전에 사람의 승인을 받는다 (터미널 프롬프트).
 * 자동 승인(AUTO_APPROVE=1)은 모의 모드에서만 허용한다.
 */
import { createInterface } from "node:readline/promises";

export type ApproveFn = (title: string, details: Record<string, string>) => Promise<boolean>;

export function makeApprover(hspMode: "live" | "mock"): ApproveFn {
  const auto = process.env.AUTO_APPROVE === "1";
  if (auto && hspMode !== "mock") {
    throw new Error("AUTO_APPROVE=1은 HSP_MODE=mock에서만 쓸 수 있습니다. live에서는 사람이 승인해야 합니다.");
  }
  return async (title, details) => {
    const lines = Object.entries(details).map(([k, v]) => `    ${k}: ${v}`);
    const quiet = process.env.LOG_QUIET === "1";
    if (!quiet) console.log(`\n  ? 승인 요청: ${title}\n${lines.join("\n")}`);
    if (auto) {
      if (!quiet) console.log("    -> 자동 승인 (mock 모드)");
      return true;
    }
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const ans = (await rl.question("    승인하시겠습니까? [y/N] ")).trim().toLowerCase();
      return ans === "y" || ans === "yes";
    } finally {
      rl.close();
    }
  };
}
