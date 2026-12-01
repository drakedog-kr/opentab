/**
 * live HSP 연결 확인: /health, 도구 8개와 입력 스키마 조회, get_chain_config.
 * 차단되면(403 등) 재시도하지 않고 알린다. 결제는 하지 않는다.
 *
 *   npm run hsp:check
 *   npm run hsp:check -- --save   # 스키마 요약을 agents/src/hsp/live-schema.snapshot.json에 저장
 */
import "dotenv/config";
import { writeFileSync } from "node:fs";
import { DEFAULT_HSP_URL, HSP_TOOLS, HspBlockedError, LiveHspClient, selectPayToken } from "../agents/src/hsp/index.js";

const url = process.env.HSP_MCP_URL || DEFAULT_HSP_URL;
console.log(`HSP MCP 서버: ${url}`);
try {
  const hsp = await LiveHspClient.connect(url);
  console.log(`접속 성공. 서버 도구: ${hsp.toolNames().join(", ")}`);
  for (const t of HSP_TOOLS) {
    console.log(`\n--- ${t}\n${JSON.stringify(hsp.inputSchema(t), null, 2)}`);
  }
  try {
    const cfg = await hsp.getChainConfig({});
    console.log(`\n--- get_chain_config 응답\n${JSON.stringify(cfg, null, 2)}`);
  } catch (e) {
    console.log(`\nget_chain_config 호출 실패 (스키마를 보고 인자를 맞춰야 할 수 있음): ${(e as Error).message}`);
  }
  if (process.argv.includes("--save")) {
    // 입력 스키마의 필드 이름과 필수 여부만 남긴다 (mock이 실제와 어긋나지 않는지 테스트에서 비교한다)
    const tools: Record<string, { properties: string[]; required: string[] }> = {};
    for (const t of HSP_TOOLS) {
      const sc = hsp.inputSchema(t);
      tools[t] = { properties: Object.keys(sc.properties ?? {}).sort(), required: [...(sc.required ?? [])].sort() };
    }
    let payToken: unknown = null;
    try {
      payToken = selectPayToken(await hsp.getChainConfig({}));
    } catch {
      /* 위에서 이미 알렸다 */
    }
    const file = "agents/src/hsp/live-schema.snapshot.json";
    writeFileSync(file, JSON.stringify({ fetched_at: new Date().toISOString(), url, tools, pay_token: payToken }, null, 2) + "\n");
    console.log(`\n스키마 요약 저장: ${file}`);
  }
  await hsp.close();
  console.log("\n결과: 도구 8개 조회 완료");
} catch (e) {
  if (e instanceof HspBlockedError) {
    console.error(`\n결과: 차단됨. ${e.message}`);
    process.exit(2);
  }
  throw e;
}
