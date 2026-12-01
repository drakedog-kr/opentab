/**
 * Live HSP connection check: /health, query of the 8 tools and their input schemas, get_chain_config.
 * If blocked (403 etc.), it reports this and does not retry. No payment is made.
 *
 *   npm run hsp:check
 *   npm run hsp:check -- --save   # Saves the schema summary to agents/src/hsp/live-schema.snapshot.json
 */
import "dotenv/config";
import { writeFileSync } from "node:fs";
import { DEFAULT_HSP_URL, HSP_TOOLS, HspBlockedError, LiveHspClient, selectPayToken } from "../agents/src/hsp/index.js";

const url = process.env.HSP_MCP_URL || DEFAULT_HSP_URL;
console.log(`HSP MCP server: ${url}`);
try {
  const hsp = await LiveHspClient.connect(url);
  console.log(`Connected. Server tools: ${hsp.toolNames().join(", ")}`);
  for (const t of HSP_TOOLS) {
    console.log(`\n--- ${t}\n${JSON.stringify(hsp.inputSchema(t), null, 2)}`);
  }
  try {
    const cfg = await hsp.getChainConfig({});
    console.log(`\n--- get_chain_config response\n${JSON.stringify(cfg, null, 2)}`);
  } catch (e) {
    console.log(`\nget_chain_config call failed (the arguments may need to be adjusted to the schema): ${(e as Error).message}`);
  }
  if (process.argv.includes("--save")) {
    // Keeps only the field names and required flags of the input schemas (a test compares them so the mock does not drift from the real server)
    const tools: Record<string, { properties: string[]; required: string[] }> = {};
    for (const t of HSP_TOOLS) {
      const sc = hsp.inputSchema(t);
      tools[t] = { properties: Object.keys(sc.properties ?? {}).sort(), required: [...(sc.required ?? [])].sort() };
    }
    let payToken: unknown = null;
    try {
      payToken = selectPayToken(await hsp.getChainConfig({}));
    } catch {
      /* already reported above */
    }
    const file = "agents/src/hsp/live-schema.snapshot.json";
    writeFileSync(file, JSON.stringify({ fetched_at: new Date().toISOString(), url, tools, pay_token: payToken }, null, 2) + "\n");
    console.log(`\nSchema summary saved: ${file}`);
  }
  await hsp.close();
  console.log("\nResult: all 8 tools queried");
} catch (e) {
  if (e instanceof HspBlockedError) {
    console.error(`\nResult: blocked. ${e.message}`);
    process.exit(2);
  }
  throw e;
}
