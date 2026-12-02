/** Seed: A builds a history with 3 prepayments, 2 to Conservative and 1 to Aggressive (3 HSP payments). Result: A at 650 points. */
import { banner, log } from "../agents/src/log.js";
import { isMain, runStandalone, type World } from "./lib/world.js";

export async function seed(w: World) {
  banner("Seed: A builds a history with 3 prepayments (2 to Conservative, 1 to Aggressive)");

  // A run that stopped midway may have made some of these prepayments already.
  // The ledger says how many each seller has recorded, and only the missing ones are paid.
  const plan = [
    { ref: w.refs.conservative, seller: w.conservative, want: 2 },
    { ref: w.refs.aggressive, seller: w.aggressive, want: 1 },
  ];
  const pending = [];
  for (const p of plan) {
    const have = (await w.ledger.statsOf(w.A.address, [p.seller.address])).paidCount;
    if (have > p.want) {
      throw new Error(`A already has ${have} payments recorded by the ${p.seller.name} seller, more than the seed's ${p.want}. Use a fresh ledger.`);
    }
    if (have > 0) {
      log("env", "seed.resume", `The ${p.seller.name} seller already has ${have} of A's ${p.want} prepayments on the ledger. Paying only the rest`, {
        seller: p.seller.address,
        recorded: have,
        wanted: p.want,
      });
    }
    for (let i = have; i < p.want; i++) pending.push(await w.A.startPrepay(p.ref, "basic"));
  }
  await Promise.all(pending.map((p) => w.A.finishPayment(p)));

  await w.expectScore(w.A, { seller: 650 });
  await w.expectScore(w.B, { seller: 400 });
}

if (isMain(import.meta.url)) await runStandalone("seed", seed);
