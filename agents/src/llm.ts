/**
 * 협상 문장과 근거 설명.
 *
 * 입력은 코드가 이미 내린 판정 결과다. LLM은 그 결과를 문장으로 옮길 뿐이고,
 * 출력은 화면과 로그에만 쓰인다. 승인 여부, 한도, 점수는 LLM 출력과 무관하다.
 * API 키가 없거나 호출이 실패하면 고정 문장 템플릿으로 동작한다.
 */
import Anthropic from "@anthropic-ai/sdk";
import { jsonSafe } from "./log.js";
import { describeDecision, type Decision, type SellerPolicy } from "./policy.js";

export interface Explanation {
  /** 상대 에이전트에게 보내는 한두 문장 */
  message: string;
  /** 사람이 읽을 근거 설명 */
  rationale: string;
  source: "llm" | "template";
}

const MODEL = "claude-opus-5-5";

const SYSTEM = `당신은 AI 에이전트 간 외상 거래에서 판매 에이전트의 대변인입니다.
입력으로 판매자의 심사 결과(JSON)를 받습니다. 이 결과는 이미 코드가 확정한 것이며 당신은 바꿀 수 없습니다.
숫자(점수, 한도, 금액, 기한)는 입력에 있는 값만 그대로 쓰고, 새 조건이나 약속을 만들지 마세요.
금액은 USDC 단위로 이미 변환되어 있습니다.

정확히 두 줄로 답하세요.
MESSAGE: 상대 에이전트에게 보내는 한국어 한두 문장
RATIONALE: 사람이 읽을 근거 설명 한국어 한 문장 (예: "점수 650점, 미결제 2 USDC, 한도 6 USDC라서 4 USDC까지 외상이 가능합니다.")`;

let client: Anthropic | undefined;

export function llmEnabled(): boolean {
  return Boolean(process.env.ANTHROPIC_API_KEY) && process.env.LLM_DISABLED !== "1";
}

export function templateExplanation(policy: SellerPolicy, decision: Decision): Explanation {
  const line = describeDecision(policy, decision);
  return { message: `[${policy.name} 판매자] ${line}`, rationale: line, source: "template" };
}

export async function explain(policy: SellerPolicy, decision: Decision, context: Record<string, unknown> = {}): Promise<Explanation> {
  const fallback = templateExplanation(policy, decision);
  if (!llmEnabled()) return fallback;
  try {
    client ??= new Anthropic();
    const input = JSON.stringify(
      { seller: policy.name, policy: { minScore: policy.minScore, needNoLate: policy.needNoLate, termDays: policy.termDays }, decision: toUsdc(decision), summary: fallback.rationale, ...context },
      jsonSafe,
    );
    const res = await client.beta.messages.create(
      {
        model: MODEL,
        max_tokens: 2000,
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        output_config: { effort: "low" },
        system: SYSTEM,
        messages: [{ role: "user", content: input }],
      },
      { timeout: 30_000, maxRetries: 1 },
    );
    if (res.stop_reason === "refusal" || res.stop_reason === "max_tokens") return fallback;
    const text = res.content
      .filter((b) => b.type === "text")
      .map((b) => (b as { text: string }).text)
      .join("\n");
    const message = /MESSAGE:\s*(.+)/.exec(text)?.[1]?.trim();
    const rationale = /RATIONALE:\s*(.+)/.exec(text)?.[1]?.trim();
    if (!message || !rationale) return fallback;
    return { message, rationale, source: "llm" };
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError) {
      console.error("  (LLM 인증 실패. 고정 문장 템플릿으로 계속합니다)");
    } else if (e instanceof Anthropic.RateLimitError) {
      console.error("  (LLM 호출 한도 초과. 고정 문장 템플릿으로 계속합니다)");
    } else if (e instanceof Anthropic.APIError) {
      console.error(`  (LLM 호출 실패 ${e.status}. 고정 문장 템플릿으로 계속합니다)`);
    } else {
      console.error(`  (LLM 호출 실패: ${(e as Error).message}. 고정 문장 템플릿으로 계속합니다)`);
    }
    return fallback;
  }
}

/** 6자리 정수 금액을 USDC 숫자 문자열로 바꿔 LLM이 단위를 헷갈리지 않게 한다 */
function toUsdc(d: Decision): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(d)) {
    out[k] = typeof v === "bigint" ? `${Number(v) / 1_000_000} USDC` : v;
  }
  return out;
}
