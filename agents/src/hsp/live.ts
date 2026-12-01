/**
 * 실제 HSP MCP 서버 연결 (Streamable HTTP).
 *
 * - 실행 환경의 공인 IP가 HSP 허용 목록에 있어야 한다. 차단되면(403 등) 재시도하지 않고 알린다.
 * - 접속 후 도구 목록과 입력 스키마를 조회해서 8개가 모두 있는지 확인한다.
 * - 응답을 지어내지 않는다. 서버가 준 JSON을 그대로 돌려준다.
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
      `HSP 서버 접속이 차단되었습니다 (${url}, ${status}). ` +
        `이 실행 환경의 공인 IP가 HSP 허용 목록에 있는지 확인하세요. 재시도하지 않습니다.`,
    );
    this.name = "HspBlockedError";
  }
}

/** GET /health. 200이 아니면 HspBlockedError */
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
        `HSP 서버에 필요한 도구가 없습니다: ${missing.join(", ")}. 서버가 준 도구: ${tools.map((t) => t.name).join(", ")}`,
      );
    }
    return self;
  }

  toolNames(): string[] {
    return [...this.schemas.keys()];
  }

  inputSchema(tool: HspTool): ToolSchema {
    const s = this.schemas.get(tool);
    if (!s) throw new Error(`스키마 없음: ${tool}`);
    return s;
  }

  /** 연결(세션)을 새로 만든다. 긴 실행 중에 세션이 끊겼을 때 쓴다 */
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
      // 도구가 준 오류가 아니라 연결 쪽 오류다. 다시 연결해 둔다.
      await this.reconnect().catch(() => undefined);
      // 다시 불러도 결과가 달라지지 않는 도구만 한 번 재시도한다.
      // create_order, finalize_payment, submit_payment는 처리됐는지 알 수 없으므로 재시도하지 않는다.
      if (!RETRY_SAFE.has(tool)) throw e;
      res = await this.client.callTool({ name: tool, arguments: args });
    }
    const parsed = parseToolResult(res as Json);
    if (res.isError) {
      throw new HspError(`${tool} 실패: ${JSON.stringify(parsed)}`, tool, findCode(parsed), parsed);
    }
    // 오류를 isError 없이 본문 코드로 돌려주는 경우
    const code = findCode(parsed);
    if (code !== undefined && code !== 0 && code !== 200 && parsed.error !== undefined) {
      throw new HspError(`${tool} 실패: ${JSON.stringify(parsed)}`, tool, code, parsed);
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
