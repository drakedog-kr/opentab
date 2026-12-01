/**
 * 장면 4: A가 공격형에 심화 리포트(5 USDC) 외상 요청 → 다른 판매자에게 진 외상까지 합쳐 4 USDC까지만 제시
 * → A가 보수형에 상환 (HSP 1건). 결과: A 700점.
 */
import { banner, log } from "../agents/src/log.js";
import { sameAddr } from "../agents/src/ledger.js";
import { USDC, formatUsdc } from "../agents/src/policy.js";
import { isMain, runStandalone, type World } from "./lib/world.js";

export async function scene4(w: World) {
  banner("장면 4: 총 미결제 잔액으로 한도를 판단한다. 그리고 기한 내 상환");
  const q = await w.A.requestCredit(w.refs.aggressive, "premium");
  w.expectDecision(q, { kind: "reduced", offered: 4n * USDC, limit: 6n * USDC, outstanding: 2n * USDC });
  if (q.decision.kind === "reduced") {
    log(w.A.actor, "buyer.decline", `축소 제시 ${formatUsdc(q.decision.offered)} USDC는 심화 리포트 가격 ${formatUsdc(BigInt(q.priceRaw))} USDC에 못 미쳐 수락하지 않음. 먼저 기존 외상을 갚는다`, {
      offered_raw: q.decision.offered,
      price_raw: q.priceRaw,
    });
  }

  const open = (await w.ledger.allIOUs()).find(
    (i) => i.status === "Open" && sameAddr(i.buyer, w.A.address) && sameAddr(i.creditor, w.conservative.address),
  );
  if (!open) throw new Error("A가 보수형에게 진 미상환 외상이 없습니다. 장면 3을 먼저 실행하세요.");
  await w.A.repay(w.refs.conservative, open.id);

  await w.expectScore(w.A, { seller: 700, outstanding: 0n });
  await w.expectScore(w.B, { seller: 500 });
}

if (isMain(import.meta.url)) await runStandalone("scene4", scene4);
