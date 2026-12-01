/** 전 구간 회귀 테스트: anvil + mock HSP로 사전 준비와 장면 1~5를 돌려 기대값을 확인한다. */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { scene1 } from "./scene1.js";
import { scene2 } from "./scene2.js";
import { scene3 } from "./scene3.js";
import { scene4 } from "./scene4.js";
import { scene5 } from "./scene5.js";
import { seed } from "./seed.js";
import { createWorld, type World } from "./lib/world.js";

const hasAnvil = existsSync(path.join(homedir(), ".foundry", "bin", "anvil"));

describe.skipIf(!hasAnvil)("데모 시나리오 (anvil + mock HSP)", () => {
  let w: World;

  beforeAll(async () => {
    Object.assign(process.env, {
      LOG_QUIET: "1",
      AUTO_APPROVE: "1",
      HSP_MODE: "mock",
      LEDGER_RPC_URL: "",
      LEDGER_ADDRESS: "",
      MOCK_HSP_STEP_MS: "20",
      MOCK_HSP_POLL_MS: "10",
      LLM_DISABLED: "1",
    });
    w = await createWorld({ name: "test", fresh: true });
  }, 30_000);

  afterAll(async () => {
    await w?.close();
  });

  it("사전 준비", () => seed(w), 30_000);
  it("장면 1: 이력 없는 B는 거절, 선불 뒤 500", () => scene1(w), 30_000);
  it("장면 2: 가짜 판매자의 기록은 통하지 않는다", () => scene2(w), 30_000);
  it("장면 3: 판매자마다 다른 조건", () => scene3(w), 30_000);
  it("장면 4: 총 미결제 잔액으로 축소 제시, 상환 뒤 700", () => scene4(w), 30_000);
  it("장면 5: 보증, 부도, 대납", () => scene5(w), 30_000);

  it("장부는 자금을 보관하지 않는다", async () => {
    expect(await w.ledger.pub.getBalance({ address: w.ledger.address })).toBe(0n);
  });

  it("이미 기록한 결제를 다시 기록할 수 없다", async () => {
    // 같은 주문을 다시 정산해도 장부 기록은 한 번뿐이다
    const before = await w.ledger.statsOf(w.B.address, w.trusted);
    const again = await w.B.prepay(w.refs.aggressive, "basic");
    expect(again.done).toBe(true);
    const after = await w.ledger.statsOf(w.B.address, w.trusted);
    expect(after.paidCount).toBe(before.paidCount + 1);
  }, 30_000);
});
