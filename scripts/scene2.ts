/**
 * Scene 2: the fake seller's wallet records 5 completed payments for B (no HSP payment) → B asks to pay later again.
 * Result: the all-records score rises to 700, but the seller-view score stays at 500, so the request is rejected.
 */
import { keccak256, toHex } from "viem";
import { banner, log } from "../agents/src/log.js";
import { short } from "../agents/src/seller.js";
import { formatUsdc } from "../agents/src/policy.js";
import { BASIC, isMain, runStandalone, type World } from "./lib/world.js";

export async function scene2(w: World) {
  banner("Scene 2: Records written by a fake seller do not count toward the seller-view score");
  const fakeWriter = w.ledger.as(w.fake);
  for (let i = 1; i <= 5; i++) {
    // A made-up reference with no real payment behind it. It did not go through HSP.
    const raw = `fake:no-hsp-payment:${w.fake.address}:${Date.now()}:${i}`;
    const tx = await fakeWriter.recordPrepaid(w.B.address, BASIC, keccak256(toHex(raw)));
    log("Fake seller", "fake.recordPrepaid", `Records a completed payment of ${formatUsdc(BASIC)} USDC for ${short(w.B.address)} (B) (${i}/5). A fake record written with no HSP payment`, {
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
