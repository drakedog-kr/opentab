import type { HspClient } from "./client.js";
import { LiveHspClient } from "./live.js";
import { MockHspClient } from "./mock.js";

export * from "./client.js";
export * from "./flow.js";
export * from "./chainFinality.js";
export { LiveHspClient, HspBlockedError, checkHealth } from "./live.js";
export { MockHspClient } from "./mock.js";

export const DEFAULT_HSP_URL = "https://mcp-qa.hashkeymerchant.com/";

/** HSP_MODE=live | mock 으로 구현을 고른다. 기본은 mock. */
export async function createHspClient(mode = process.env.HSP_MODE ?? "mock"): Promise<HspClient> {
  if (mode === "mock") return new MockHspClient();
  if (mode === "live") return LiveHspClient.connect(process.env.HSP_MCP_URL || DEFAULT_HSP_URL);
  throw new Error(`HSP_MODE는 live 또는 mock이어야 합니다: ${mode}`);
}
