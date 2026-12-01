/**
 * live HSP 연결 확인: /health, 도구 8개와 입력 스키마 조회, get_chain_config.
 * 차단되면(403 등) 재시도하지 않고 알린다. 결제는 하지 않는다.
 *
 *   npm run hsp:check
 */
import "dotenv/config";
import { DEFAULT_HSP_URL, HSP_TOOLS, HspBlockedError, LiveHspClient } from "../agents/src/hsp/index.js";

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
  await hsp.close();
  console.log("\n결과: 도구 8개 조회 완료");
} catch (e) {
  if (e instanceof HspBlockedError) {
    console.error(`\n결과: 차단됨. ${e.message}`);
    process.exit(2);
  }
  throw e;
}
