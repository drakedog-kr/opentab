/**
 * Negotiation sentence and rationale.
 *
 * The input is a decision the code has already made. The LLM only puts that result into words, and
 * its output is used only on screen and in logs. Approval, credit limit and score do not depend on the LLM output.
 * Without an API key, or when the call fails, the fixed sentence template is used.
 */
import Anthropic from "@anthropic-ai/sdk";
import { jsonSafe } from "./log.js";
import { describeDecision, type Decision, type SellerPolicy } from "./policy.js";

export interface Explanation {
  /** One or two sentences sent to the other agent */
  message: string;
  /** Rationale for a human reader */
  rationale: string;
  source: "llm" | "template";
}

const MODEL = "claude-opus-5-5";

const SYSTEM = `You are the spokesperson for a seller agent in credit trades between AI agents.
The input is the seller's assessment result (JSON). This result has already been fixed by code and you cannot change it.
For numbers (score, credit limit, amount, term), use only the values in the input exactly as they are, and do not make up new conditions or promises.
Amounts are already converted to USDC.

Answer in exactly two lines.
MESSAGE: one or two sentences in English sent to the other agent
RATIONALE: one sentence in English giving the rationale for a human reader (e.g. "With a score of 650, 2 USDC outstanding and a credit limit of 6 USDC, up to 4 USDC can be bought on credit.")`;

let client: Anthropic | undefined;

export function llmEnabled(): boolean {
  return Boolean(process.env.ANTHROPIC_API_KEY) && process.env.LLM_DISABLED !== "1";
}

export function templateExplanation(policy: SellerPolicy, decision: Decision): Explanation {
  const line = describeDecision(policy, decision);
  return { message: `[${policy.name} seller] ${line}`, rationale: line, source: "template" };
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
      console.error("  (LLM authentication failed. Continuing with the fixed sentence template)");
    } else if (e instanceof Anthropic.RateLimitError) {
      console.error("  (LLM rate limit exceeded. Continuing with the fixed sentence template)");
    } else if (e instanceof Anthropic.APIError) {
      console.error(`  (LLM call failed ${e.status}. Continuing with the fixed sentence template)`);
    } else {
      console.error(`  (LLM call failed: ${(e as Error).message}. Continuing with the fixed sentence template)`);
    }
    return fallback;
  }
}

/** Converts 6-decimal integer amounts to USDC number strings so the LLM does not confuse the units */
function toUsdc(d: Decision): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(d)) {
    out[k] = typeof v === "bigint" ? `${Number(v) / 1_000_000} USDC` : v;
  }
  return out;
}
