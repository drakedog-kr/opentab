/**
 * Follows one payment through the real HSP to see the response shapes and measure the time to finality.
 * Nothing is written to the ledger.
 *
 *   npm run hsp:probe            # Up to order creation and payment preparation. No signing or submission (no money moves)
 *   npm run hsp:probe -- --pay   # Actually pays. Asks for approval in the terminal before signing and before submitting
 *
 * The payment amount is PROBE_USDC (default 1). Buyer A pays the Conservative seller.
 * The length of one day (DAY_LENGTH_SECONDS) is chosen from the finality time measured here.
 */
import "dotenv/config";
import { mkdirSync, writeFileSync } from "node:fs";
import { makeApprover } from "../agents/src/approve.js";
import {
  DEFAULT_HSP_URL,
  DEFAULT_MAX_FEE_RAW,
  HspBlockedError,
  LiveHspClient,
  buildArgs,
  checkTypedData,
  createOrder,
  formatResultReport,
  payOrder,
  resultReport,
  selectPayToken,
  waitFinalized,
} from "../agents/src/hsp/index.js";
import { jsonSafe, log } from "../agents/src/log.js";
import { formatUsdc } from "../agents/src/policy.js";
import { loadWallets } from "../agents/src/wallets.js";

const pay = process.argv.includes("--pay");
const merchantName = process.env.TEAM_NAME?.trim();
if (!merchantName) {
  console.error("TEAM_NAME is missing from .env. Set it to the team name registered with HSP (no name is made up in its place).");
  process.exit(1);
}
const amountRaw = BigInt(Math.round(Number(process.env.PROBE_USDC ?? "1") * 1_000_000));
const w = loadWallets(false, ["DEPLOYER_KEY", "FAKE_SELLER_KEY", "SELLER_AGGRESSIVE_KEY", "BUYER_B_KEY"]);
const seller = w.conservative;
const buyer = w.A;
const record: Record<string, unknown> = { started_at: new Date().toISOString(), mode: "live", pay, merchant_name: merchantName };

let hsp: LiveHspClient;
try {
  hsp = await LiveHspClient.connect(process.env.HSP_MCP_URL || DEFAULT_HSP_URL);
} catch (e) {
  if (e instanceof HspBlockedError) {
    console.error(e.message);
    process.exit(2);
  }
  throw e;
}

try {
  const approve = makeApprover("live");
  const values = {
    "Merchant name (merchant_name)": merchantName,
    "Pay-to address (Conservative seller)": seller.address,
    "Payer address (buyer A)": buyer.address,
    Amount: `${formatUsdc(amountRaw)} USD`,
    Action: pay ? "proceeds to a real payment" : "up to order creation and payment preparation (no signing or submission)",
  };
  if (pay) {
    // A run that moves money is confirmed by a human in the terminal. The HSP guide asks for one item at a time.
    const items: Array<[string, Record<string, string>]> = [
      ["Confirm the HSP team name, merchant_name", { "Merchant name (merchant_name)": merchantName }],
      ["Confirm the recipient address, pay_to", { "Pay-to address (Conservative seller)": seller.address }],
      ["Confirm the payer address", { "Payer address (buyer A)": buyer.address, Amount: values.Amount }],
    ];
    for (const [title, details] of items) {
      if (!(await approve(title, details))) throw new Error(`The human did not confirm (${title}). Stopping.`);
    }
  } else {
    // A run without signing or submission only shows the values it uses. The merchant name is TEAM_NAME from .env.
    console.log("\nCheck without signing (no money moves):");
    for (const [k, v] of Object.entries(values)) console.log(`    ${k}: ${v}`);
  }

  const order = await createOrder(hsp, { merchantName, payTo: seller.address, amountRaw, description: "probe" }, log, "probe");
  record.order = order;

  const got = await hsp.getOrder(buildArgs("get_order", hsp.inputSchema("get_order"), { flow_id: order.flowId }));
  record.get_order = got;
  console.log(`\n--- get_order response\n${JSON.stringify(got, null, 2)}`);

  const { token } = selectPayToken(await hsp.getChainConfig({}));
  const prep = await hsp.preparePayment(
    buildArgs("prepare_payment", hsp.inputSchema("prepare_payment"), {
      flow_id: order.flowId,
      payer: buyer.address,
      protocol: token.payment_protocol,
    }),
  );
  record.prepare_payment = prep;
  console.log(`\n--- prepare_payment response\n${JSON.stringify(prep, null, 2)}`);

  const totalRaw = BigInt(String(prep.token_total_raw ?? -1));
  if (totalRaw < 0n) {
    console.log("\nWarning: the response has no token_total_raw. flow.ts must be changed to match the real response.");
  } else {
    console.log(`\nTotal amount to sign ${formatUsdc(totalRaw)} ${token.symbol} (order ${formatUsdc(amountRaw)}, fee ${formatUsdc(totalRaw - amountRaw)})`);
    try {
      checkTypedData(prep.eip712, { protocol: token.payment_protocol, payer: buyer.address, payTo: seller.address, token, totalRaw });
      console.log("Data to sign passed verification: the pay-to address, payer address, amount, token and chain match.");
    } catch (e) {
      console.log(`Data to sign failed verification: ${(e as Error).message}`);
    }
  }

  if (!pay) {
    console.log("\nThis is the end of the check without signing. For a real payment, run `npm run hsp:probe -- --pay` yourself and approve it.");
  } else {
    const t0 = Date.now();
    const paid = await payOrder(hsp, {
      flowId: order.flowId,
      account: buyer,
      expectedPayTo: seller.address,
      amountRaw,
      maxFeeRaw: DEFAULT_MAX_FEE_RAW,
      expectedMerchantName: merchantName,
      approve,
      log,
      actor: "probe",
    });
    record.submit_payment = paid.submitted;
    const submittedAt = Date.now();
    const timeline: Array<{ status: string; seconds: number }> = [];
    const fin = await waitFinalized(hsp, {
      flowId: order.flowId,
      merchantName,
      actor: "probe",
      timeoutMs: 60 * 60_000,
      log: (actor, event, human, data) => {
        const seconds = Math.round((Date.now() - submittedAt) / 1000);
        timeline.push({ status: String(data?.status), seconds });
        log(actor, event, `${human} (${seconds} s after submission)`, data);
      },
    });
    record.query_payment_final = fin.response;
    record.timeline = timeline;
    record.seconds_submit_to_finalized = Math.round((Date.now() - submittedAt) / 1000);
    record.seconds_total = Math.round((Date.now() - t0) / 1000);
    console.log(`\n--- Time to finality`);
    for (const t of timeline) console.log(`  ${t.status.padEnd(20)} ${t.seconds} s after submission`);
    console.log(`\n${record.seconds_submit_to_finalized} s from submission to payment-finalized. DAY_LENGTH_SECONDS is chosen from this value.`);

    // The result report from the HSP guide, from values actually returned or retained
    const report = resultReport({ status: fin.status, merchantName, response: fin.response, tokenTotalRaw: paid.totalRaw });
    record.result_report = report;
    console.log(`\n${formatResultReport(report)}`);
  }
} catch (e) {
  record.error = (e as Error).message;
  console.error(`\nFailed: ${(e as Error).message}`);
  process.exitCode = 1;
} finally {
  mkdirSync("runs", { recursive: true });
  const file = `runs/hsp-probe-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
  writeFileSync(file, JSON.stringify(record, jsonSafe, 2));
  console.log(`Record: ${file}`);
  await hsp.close();
}
