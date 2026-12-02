import type { HspClient } from "./client.js";
import { LiveHspClient } from "./live.js";
import { MockHspClient } from "./mock.js";

export * from "./client.js";
export * from "./flow.js";
export * from "./chainFinality.js";
export { LiveHspClient, HspBlockedError, checkHealth } from "./live.js";
export { MockHspClient } from "./mock.js";

export const DEFAULT_HSP_URL = "https://mcp-qa.hashkeymerchant.com/";
/**
 * Origin of the HSP gateway, where a payment record is read by flow_id (GET /api/v1/payment/flow/{flow_id}).
 * It is the origin of the payment_url the live server returns from create_order. HSP_GATEWAY_URL overrides it.
 */
export const DEFAULT_HSP_GATEWAY_URL = "https://merchant-qa.hashkeymerchant.com";

/** HSP_MODE=live | mock selects the implementation. The default is mock. */
export async function createHspClient(mode = process.env.HSP_MODE ?? "mock"): Promise<HspClient> {
  if (mode === "mock") return new MockHspClient();
  if (mode === "live") return LiveHspClient.connect(process.env.HSP_MCP_URL || DEFAULT_HSP_URL);
  throw new Error(`HSP_MODE must be live or mock: ${mode}`);
}
