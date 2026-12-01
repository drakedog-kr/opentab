/**
 * 장면 2: 가짜 판매자 지갑이 B의 결제 완료 5건을 기록한다 (HSP 결제 없음) → B가 다시 후불 요청.
 * 결과: 전체 기록 점수는 700으로 오르지만 판매자 기준 점수는 500 그대로라 거절된다.
 */
import { keccak256, toHex } from "viem";
import { banner, log } from "../agents/src/log.js";
import { short } from "../agents/src/seller.js";
import { BASIC, isMain, runStandalone, type World } from "./lib/world.js";

export async function scene2(w: World) {
  banner("장면 2: 가짜 판매자의 기록은 판매자 기준 점수에 통하지 않는다");
  const fakeWriter = w.ledger.as(w.fake);
  for (let i = 1; i <= 5; i++) {
    // 실제 결제가 없는 지어낸 참조. HSP를 거치지 않았다.
    const raw = `fake:no-hsp-payment:${w.fake.address}:${Date.now()}:${i}`;
    const tx = await fakeWriter.recordPrepaid(w.B.address, BASIC, keccak256(toHex(raw)));
    log("가짜 판매자", "fake.recordPrepaid", `${short(w.B.address)}(B)의 결제 완료 2 USDC를 기록 (${i}/5). HSP 결제 없이 올린 가짜 기록`, {
      buyer: w.B.address,
      creditor: w.fake.address,
      payment_ref_raw: raw,
      hsp: "none",
      tx,
    });
  }
  await w.expectScore(w.B, { all: 700, seller: 500 });

  const q1 = await w.B.requestCredit(w.refs.conservative, "basic");
  w.expectDecision(q1, { kind: "reject_score", score: 500 });
  const q2 = await w.B.requestCredit(w.refs.aggressive, "basic");
  w.expectDecision(q2, { kind: "reject_score", score: 500 });
  await w.expectScore(w.A, { seller: 650 });
}

if (isMain(import.meta.url)) await runStandalone("scene2", scene2);
