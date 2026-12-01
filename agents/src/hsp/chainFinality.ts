/**
 * 결제 체인에서 거래의 확정 여부를 직접 확인한다 (대체 경로).
 *
 * 기본 동작은 HSP의 payment-finalized만 인정하는 것이다.
 * HSP가 payment-included/safe까지 알려 준 뒤 조회 오류를 낼 때에 한해,
 * HSP_FINALITY_FALLBACK=onchain 이면 HSP가 알려 준 거래 해시를 체인에서 검증한다.
 */
import { createPublicClient, http, parseEventLogs, erc20Abi, type Address, type Hex } from "viem";

export interface ChainCheck {
  /** 거래가 성공했는가 */
  success: boolean;
  /** 이 거래에서 token이 from에서 to로 옮겨진 합계 */
  transferredRaw: bigint;
  blockNumber: bigint;
  /** 체인의 최신 확정(finalized) 블록 */
  finalizedBlock: bigint;
  /** 거래가 든 블록이 확정되었는가 */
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
  if (!url) throw new Error(`결제 체인(${chainId})의 RPC 주소를 모릅니다. .env에 PAYMENT_RPC_URL을 넣어 주세요.`);
  return url;
}

export function finalityFallbackEnabled(): boolean {
  return process.env.HSP_FINALITY_FALLBACK === "onchain";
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
