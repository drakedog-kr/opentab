/**
 * 장면 5: B가 A의 보증으로 보수형에 2 USDC 외상 → 기한과 유예 경과 → 부도 → A가 대납 (HSP 1건).
 * 결과: B 200점, A 620점. A는 보수형에서 자격을 잃고 공격형에서는 유지한다.
 */
import { banner } from "../agents/src/log.js";
import { USDC } from "../agents/src/policy.js";
import { BASIC, isMain, runStandalone, type World } from "./lib/world.js";

export async function scene5(w: World) {
  banner("장면 5: 보증으로 외상을 받고, 부도가 나면 보증인이 대납한다");
  const q0 = await w.B.requestCredit(w.refs.conservative, "basic");
  w.expectDecision(q0, { kind: "reject_score", score: 500 });

  const guarantor = w.A.ref();
  const q = await w.B.requestCredit(w.refs.conservative, "basic", guarantor);
  w.expectDecision(q, {
    kind: "guarantee_approve",
    score: 500,
    guarantorScore: 700,
    guarantorLimit: 4n * USDC,
    guarantorAvailable: 2n * USDC,
    termDays: 1,
  });
  const credit = await w.B.acceptCredit(w.refs.conservative, q, guarantor);
  await w.expectScore(w.A, { seller: 700, outstanding: BASIC });
  await w.expectScore(w.B, { seller: 450, outstanding: BASIC });
  await w.summary("장면 5 외상 개설 후");

  // B는 갚지 않는다. 기한(1일)과 유예(1일)가 지난다.
  await w.passDays(2);
  const swept = await w.conservative.sweep();
  if (!swept.defaulted.includes(BigInt(credit.iouId))) throw new Error(`외상 #${credit.iouId}가 부도 처리되지 않았습니다.`);
  // 보증인 A가 청구를 받아 대납을 마칠 때까지 기다린다
  await w.A.whenIdle();

  await w.expectScore(w.B, { seller: 200, all: 400, outstanding: 0n });
  await w.expectScore(w.A, { seller: 620, outstanding: 0n });

  // 이후: A는 보수형에서 자격 상실, 공격형에서는 유지. B는 부도 이력으로 선불만 가능.
  w.expectDecision(await w.A.requestCredit(w.refs.conservative, "basic"), { kind: "reject_score", score: 620 });
  w.expectDecision(await w.A.requestCredit(w.refs.aggressive, "basic"), { kind: "approve", score: 620, limit: 8n * USDC, termDays: 7 });
  w.expectDecision(await w.B.requestCredit(w.refs.aggressive, "basic"), { kind: "reject_default", score: 200 });
}

if (isMain(import.meta.url)) await runStandalone("scene5", scene5);
