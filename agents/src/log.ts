/** 모든 단계를 JSON 한 줄과 사람이 읽는 한 줄로 남긴다. */
export type LogFn = (actor: string, event: string, human: string, data?: Record<string, unknown>) => void;

export const jsonSafe = (_k: string, v: unknown) => (typeof v === "bigint" ? v.toString() : v);

let sink: ((line: string) => void) | undefined;
/** JSON 줄을 파일 등으로도 보내고 싶을 때 */
export function setLogSink(fn: ((line: string) => void) | undefined) {
  sink = fn;
}

const quiet = () => process.env.LOG_QUIET === "1";

export const log: LogFn = (actor, event, human, data = {}) => {
  const line = JSON.stringify({ ts: new Date().toISOString(), actor, event, ...data }, jsonSafe);
  sink?.(line);
  if (quiet()) return;
  console.log(line);
  console.log(`  ▸ [${actor}] ${human}`);
};

export function banner(title: string) {
  if (quiet()) return;
  console.log(`\n${"=".repeat(72)}\n${title}\n${"=".repeat(72)}`);
}
