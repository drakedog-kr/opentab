/**
 * Check before a testnet run. Read-only (sends no transactions).
 *
 *   npm run preflight
 *
 * - Ledger chain (HSK): gas balances of the wallets that write records to the ledger (deployer, both sellers, fake seller)
 * - Payment chain (Ethereum Sepolia): test USDC and ETH of buyers A and B
 * - Required .env values, ledger address, HSP server status
 */
import "dotenv/config";
import { createPublicClient, erc20Abi, formatEther, http, type Address } from "viem";
import { DEFAULT_HSP_URL, HspBlockedError, LiveHspClient, checkHealth, selectPayToken } from "../agents/src/hsp/index.js";
import { formatUsdc } from "../agents/src/policy.js";
import { BASIC } from "./lib/world.js";
import { loadWallets } from "../agents/src/wallets.js";

const HSK_TESTNET_RPC = "https://testnet.hsk.xyz";
const ledgerRpc = process.env.LEDGER_RPC_URL?.trim() || HSK_TESTNET_RPC;
const paymentRpc = process.env.PAYMENT_RPC_URL?.trim() || "https://ethereum-sepolia-rpc.publicnode.com";
/** Test token for payments from the organizers' guide (Circle test USDC on Ethereum Sepolia). The actual value is set by HSP get_chain_config. */
const paymentToken = (process.env.PAYMENT_TOKEN?.trim() || "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238") as Address;

// Gas needed for one full run (deployment + seed + scenes 1-5). Based on the maximums in the forge gas report, assuming a gas price of 2 gwei.
const GAS_NEED: Record<string, { gas: bigint; why: string }> = {
  deployer: { gas: 2_700_000n, why: "1 deployment" },
  conservative: { gas: 1_300_000n, why: "3 prepayments, 2 IOUs, 1 repayment, 1 default, 1 guarantor payment" },
  aggressive: { gas: 150_000n, why: "1 prepayment" },
  fake: { gas: 700_000n, why: "5 fake records" },
};
const USDC_NEED = { A: 5n * BASIC, B: BASIC };

let problems = 0;
const ok = (b: boolean) => {
  if (!b) problems++;
  return b ? "✔" : "✘";
};
const row = (mark: string, what: string, detail: string) => console.log(`  ${mark} ${what.padEnd(16)} ${detail}`);

const w = loadWallets(false);

// ---------------------------------------------------------------- .env
console.log("\n[.env]");
const hspMode = process.env.HSP_MODE ?? "mock";
row("·", "HSP_MODE", hspMode);
row(ok(Boolean(process.env.TEAM_NAME?.trim())), "TEAM_NAME", process.env.TEAM_NAME?.trim() || "empty. Required for live HSP");
row(process.env.LEDGER_RPC_URL?.trim() ? "✔" : "·", "LEDGER_RPC_URL", process.env.LEDGER_RPC_URL?.trim() || `empty (the check uses ${HSK_TESTNET_RPC})`);

// ---------------------------------------------------------------- ledger chain
const ledgerClient = createPublicClient({ transport: http(ledgerRpc) });
const chainId = await ledgerClient.getChainId();
const gasPrice = await ledgerClient.getGasPrice();
const assumed = gasPrice * 2n; // calculated at 2x the current price to leave a margin
console.log(`\n[Ledger chain] chainId ${chainId}, gas price ${Number(gasPrice) / 1e9} gwei`);
for (const [role, need] of Object.entries(GAS_NEED)) {
  const addr = w[role as keyof typeof w].address;
  const bal = await ledgerClient.getBalance({ address: addr });
  const required = need.gas * assumed;
  const runs = required > 0n ? bal / required : 0n;
  row(
    ok(bal >= required),
    role,
    `${addr}  balance ${formatEther(bal)} HSK, one run needs about ${formatEther(required)} HSK (${need.why})` + (bal >= required ? `, about ${runs}x that amount` : ""),
  );
}

const ledgerAddr = process.env.LEDGER_ADDRESS?.trim();
if (ledgerAddr) {
  const code = await ledgerClient.getCode({ address: ledgerAddr as Address });
  row(ok(Boolean(code && code !== "0x")), "LEDGER_ADDRESS", `${ledgerAddr} ${code && code !== "0x" ? "contract found" : "no contract at this address"}`);
} else {
  row(ok(false), "LEDGER_ADDRESS", "empty. Set the address after deployment");
}

// ---------------------------------------------------------------- payment chain
const pay = createPublicClient({ transport: http(paymentRpc) });
try {
  const payChain = await pay.getChainId();
  const [symbol, decimals] = await Promise.all([
    pay.readContract({ address: paymentToken, abi: erc20Abi, functionName: "symbol" }),
    pay.readContract({ address: paymentToken, abi: erc20Abi, functionName: "decimals" }),
  ]);
  console.log(`\n[Payment chain] chainId ${payChain}, token ${symbol} ${paymentToken} (${decimals} decimals, per the organizers' guide)`);
  for (const name of ["A", "B"] as const) {
    const addr = w[name].address;
    const [bal, eth] = await Promise.all([
      pay.readContract({ address: paymentToken, abi: erc20Abi, functionName: "balanceOf", args: [addr] }),
      pay.getBalance({ address: addr }),
    ]);
    row(ok(bal >= USDC_NEED[name]), `Buyer ${name}`, `${addr}  ${formatUsdc(bal)} USDC (one run needs ${formatUsdc(USDC_NEED[name])}), ETH ${formatEther(eth)}`);
  }
} catch (e) {
  problems++;
  console.log(`\n[Payment chain] query failed: ${(e as Error).message.split("\n")[0]}`);
}

// ---------------------------------------------------------------- HSP
console.log("\n[HSP]");
const hspUrl = process.env.HSP_MCP_URL || DEFAULT_HSP_URL;
try {
  const h = await checkHealth(hspUrl);
  row("✔", "health", `${hspUrl} responded ${h.status}`);
  // The payment protocol is read from the real get_chain_config response
  const live = await LiveHspClient.connect(hspUrl);
  try {
    const { token, network } = selectPayToken(await live.getChainConfig({}));
    const needsApproval = token.payment_protocol !== "eip3009";
    row(
      "✔",
      "payment token",
      `${token.symbol} ${token.address} on ${network.display_name ?? network.name}, protocol ${token.payment_protocol}` +
        (needsApproval ? ` → the buyer must have approved the token for ${token.permit2_spender}` : " → the buyer needs no token approval and no gas"),
    );
  } finally {
    await live.close();
  }
} catch (e) {
  const blocked = e instanceof HspBlockedError;
  problems++;
  row("✘", "health", blocked ? `${hspUrl} blocked (${e.status}). Waiting for the IP to be allowlisted. Not retrying` : (e as Error).message);
}

console.log(problems === 0 ? "\nReady." : `\nItems remaining: ${problems}.`);
