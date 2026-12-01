/** Records every step as one JSON line and one human-readable line. */
export type LogFn = (actor: string, event: string, human: string, data?: Record<string, unknown>) => void;

export const jsonSafe = (_k: string, v: unknown) => (typeof v === "bigint" ? v.toString() : v);

let sink: ((line: string) => void) | undefined;
/** For also sending the JSON lines elsewhere, such as to a file */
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
