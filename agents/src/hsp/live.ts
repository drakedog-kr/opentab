/**
 * Connection to the real HSP MCP server (Streamable HTTP).
 *
 * - The public IP of the runtime environment must be on HSP's allowlist. If blocked (403 etc.), it reports this and does not retry.
 * - After connecting, it queries the tool list and input schemas and checks that all 8 are present.
 * - Responses are never made up. The JSON the server gave is returned as is.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { BaseHspClient, HSP_TOOLS, HspError, type HspTool, type Json, type ToolSchema } from "./client.js";

export class HspBlockedError extends Error {
  constructor(
    readonly url: string,
    readonly status: number | string,
  ) {
    super(
      `Access to the HSP server is blocked (${url}, ${status}). ` +
        `Check that this runtime environment's public IP is on HSP's allowlist. Not retrying.`,
    );
    this.name = "HspBlockedError";
  }
}

/** GET /health. HspBlockedError if not 200 */
export async function checkHealth(baseUrl: string): Promise<{ status: number; body: string }> {
  const url = new URL("health", baseUrl.endsWith("/") ? baseUrl : baseUrl + "/").toString();
  let res: Response;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  } catch (e) {
    throw new HspBlockedError(url, (e as Error).message);
  }
  const body = await res.text().catch(() => "");
  if (!res.ok) throw new HspBlockedError(url, res.status);
  return { status: res.status, body };
}

const RETRY_SAFE = new Set<HspTool>(["get_chain_config", "get_order", "query_payment", "prepare_payment", "estimate_fee"]);

export class LiveHspClient extends BaseHspClient {
  readonly mode = "live" as const;
  private schemas = new Map<string, ToolSchema>();

  private constructor(
    private client: Client,
    readonly url: string,
  ) {
    super();
  }

  static async connect(url: string): Promise<LiveHspClient> {
    await checkHealth(url);
    const client = new Client({ name: "opentab-credit-ledger", version: "0.1.0" });
    const transport = new StreamableHTTPClientTransport(new URL(url));
    try {
      await client.connect(transport);
    } catch (e) {
      const msg = (e as Error).message ?? String(e);
      if (/\b(401|403)\b/.test(msg)) throw new HspBlockedError(url, msg);
      throw e;
    }
    const self = new LiveHspClient(client, url);
    const { tools } = await client.listTools();
    for (const t of tools) self.schemas.set(t.name, t.inputSchema as ToolSchema);
    const missing = HSP_TOOLS.filter((t) => !self.schemas.has(t));
    if (missing.length > 0) {
      await client.close();
      throw new Error(
        `The HSP server lacks required tools: ${missing.join(", ")}. Tools the server gave: ${tools.map((t) => t.name).join(", ")}`,
      );
    }
    return self;
  }

  toolNames(): string[] {
    return [...this.schemas.keys()];
  }

  inputSchema(tool: HspTool): ToolSchema {
    const s = this.schemas.get(tool);
    if (!s) throw new Error(`No schema: ${tool}`);
    return s;
  }

  /** Creates a new connection (session). Used when the session drops during a long run */
  private async reconnect(): Promise<void> {
    await this.client.close().catch(() => undefined);
    const client = new Client({ name: "opentab-credit-ledger", version: "0.1.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(this.url)));
    this.client = client;
  }

  async call(tool: HspTool, args: Json): Promise<Json> {
    let res;
    try {
      res = await this.client.callTool({ name: tool, arguments: args });
    } catch (e) {
      // This is a connection-side error, not an error the tool gave. Reconnect so the next call has a session.
      await this.reconnect().catch(() => undefined);
      // Only tools whose result does not change when called again are retried, once.
      // create_order, finalize_payment and submit_payment are not retried, because it is unknown whether they were processed.
      if (!RETRY_SAFE.has(tool)) throw e;
      res = await this.client.callTool({ name: tool, arguments: args });
    }
    const parsed = parseToolResult(res as Json);
    if (res.isError) {
      throw new HspError(`${tool} failed: ${JSON.stringify(parsed)}`, tool, findCode(parsed), parsed);
    }
    // Case where the error comes back as a code in the body, without isError
    const code = findCode(parsed);
    if (code !== undefined && code !== 0 && code !== 200 && parsed.error !== undefined) {
      throw new HspError(`${tool} failed: ${JSON.stringify(parsed)}`, tool, code, parsed);
    }
    return parsed;
  }

  async close() {
    await this.client.close();
  }
}

function parseToolResult(res: Json): Json {
  if (res.structuredContent && typeof res.structuredContent === "object") {
    return res.structuredContent as Json;
  }
  const content = (res.content as Array<{ type: string; text?: string }> | undefined) ?? [];
  const text = content
    .filter((c) => c.type === "text")
    .map((c) => c.text ?? "")
    .join("");
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : { value: v };
  } catch {
    return { text };
  }
}

function findCode(o: Json): number | undefined {
  for (const v of [o.code, o.error_code, (o.error as Json | undefined)?.code]) {
    const n = typeof v === "string" ? Number(v) : v;
    if (typeof n === "number" && Number.isFinite(n)) return n;
  }
  const m = /\b(3\d{4})\b/.exec(typeof o.text === "string" ? o.text : "");
  return m ? Number(m[1]) : undefined;
}
