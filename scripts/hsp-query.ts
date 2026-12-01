/**
 * Queries the order and payment status on the real HSP by flow_id (read-only).
 *
 *   npm run hsp:query -- <flow_id>
 */
import "dotenv/config";
import { DEFAULT_HSP_URL, LiveHspClient, buildArgs } from "../agents/src/hsp/index.js";

const flowId = process.argv[2];
const merchantName = process.env.TEAM_NAME?.trim();
if (!flowId || !merchantName) {
  console.error("Usage: npm run hsp:query -- <flow_id>   (TEAM_NAME required in .env)");
  process.exit(1);
}
const hsp = await LiveHspClient.connect(process.env.HSP_MCP_URL || DEFAULT_HSP_URL);
try {
  const res = await hsp.queryPayment(
    buildArgs("query_payment", hsp.inputSchema("query_payment"), { flow_id: flowId, expected_merchant_name: merchantName }),
  );
  console.log(JSON.stringify(res, null, 2));
} catch (e) {
  console.error(`Query failed: ${(e as Error).message}`);
  process.exitCode = 1;
} finally {
  await hsp.close();
}
