/**
 * Checks directly on the payment chain whether a transaction is finalized (fallback).
 *
 * The default behaviour accepts only payment-finalized from HSP query_payment.
 * Only when query_payment has reported up to payment-included/safe and then returns a lookup error,
 * and HSP_FINALITY_FALLBACK contains onchain, is the transaction hash HSP reported verified on chain.
 */
import { createPublicClient, http, parseEventLogs, erc20Abi, type Address, type Hex } from "viem";

export interface ChainCheck {
  /** Whether the transaction succeeded */
  success: boolean;
  /** Total of token moved from `from` to `to` in this transaction */
  transferredRaw: bigint;
  blockNumber: bigint;
  /** Latest finalized block of the chain */
  finalizedBlock: bigint;
  /** Whether the block containing the transaction is finalized */
  finalized: boolean;
}

export interface ChainVerifier {
  readonly rpcUrl: string;
  check(p: { txHash: string; token: string; from: string; to: string }): Promise<ChainCheck>;
}

const DEFAULT_PAYMENT_RPC: Record<number, string> = {
  11155111: "https://ethereum-sepolia-rpc.publicnode.com",
};

export function paymentRpcUrl(chainId: number): string {
  const url = process.env.PAYMENT_RPC_URL?.trim() || DEFAULT_PAYMENT_RPC[chainId];
  if (!url) throw new Error(`The RPC URL of the payment chain (${chainId}) is not known. Set PAYMENT_RPC_URL in .env.`);
  return url;
}

/**
 * HSP_FINALITY_FALLBACK: no fallback when left empty.
 * "gateway" = the HSP gateway's payment status, "onchain" = direct check on the payment chain. Both can be given, separated by a comma.
 */
export function finalityFallbackConfig(): { gateway: boolean; onchain: boolean } {
  const parts = (process.env.HSP_FINALITY_FALLBACK ?? "")
    .split(",")
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean);
  const unknown = parts.filter((x) => x !== "gateway" && x !== "onchain");
  if (unknown.length) throw new Error(`Unknown value in HSP_FINALITY_FALLBACK: ${unknown.join(", ")} (only gateway and onchain are allowed)`);
  return { gateway: parts.includes("gateway"), onchain: parts.includes("onchain") };
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export function rpcChainVerifier(rpcUrl: string): ChainVerifier {
  const client = createPublicClient({ transport: http(rpcUrl) });
  return {
    rpcUrl,
    async check({ txHash, token, from, to }) {
      const receipt = await client.getTransactionReceipt({ hash: txHash as Hex });
      const transfers = parseEventLogs({ abi: erc20Abi, eventName: "Transfer", logs: receipt.logs }).filter(
        (l) => same(l.address, token) && same(l.args.from as Address, from) && same(l.args.to as Address, to),
      );
      const transferredRaw = transfers.reduce((a, l) => a + (l.args.value as bigint), 0n);
      const finalizedBlock = (await client.getBlock({ blockTag: "finalized" })).number;
      return {
        success: receipt.status === "success",
        transferredRaw,
        blockNumber: receipt.blockNumber,
        finalizedBlock,
        finalized: receipt.blockNumber <= finalizedBlock,
      };
    },
  };
}
