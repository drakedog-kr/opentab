/**
 * Reads from and writes to the CreditLedger contract.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import {
  createPublicClient,
  createWalletClient,
  defineChain,
  http,
  parseEventLogs,
  type Address,
  type Chain,
  type Hex,
  type LocalAccount,
  type PublicClient,
} from "viem";
import { ledgerAbi, ledgerBytecode } from "./ledgerAbi.js";
import type { Stats } from "./policy.js";

export const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000" as Address;
export const ANVIL_CHAIN_ID = 31337;

export interface Terms {
  buyer: Address;
  creditor: Address;
  amount: bigint;
  termDays: bigint;
  guarantor: Address;
  nonce: bigint;
  sigDeadline: bigint;
}

/** Shape used when sent over HTTP (bigint as string) */
export interface TermsWire {
  buyer: string;
  creditor: string;
  amount: string;
  termDays: string;
  guarantor: string;
  nonce: string;
  sigDeadline: string;
}

export const termsToWire = (t: Terms): TermsWire => ({
  buyer: t.buyer,
  creditor: t.creditor,
  amount: t.amount.toString(),
  termDays: t.termDays.toString(),
  guarantor: t.guarantor,
  nonce: t.nonce.toString(),
  sigDeadline: t.sigDeadline.toString(),
});

export const termsFromWire = (w: TermsWire): Terms => ({
  buyer: w.buyer as Address,
  creditor: w.creditor as Address,
  amount: BigInt(w.amount),
  termDays: BigInt(w.termDays),
  guarantor: w.guarantor as Address,
  nonce: BigInt(w.nonce),
  sigDeadline: BigInt(w.sigDeadline),
});

export const TERMS_TYPES = {
  IOUTerms: [
    { name: "buyer", type: "address" },
    { name: "creditor", type: "address" },
    { name: "amount", type: "uint256" },
    { name: "termDays", type: "uint256" },
    { name: "guarantor", type: "address" },
    { name: "nonce", type: "uint256" },
    { name: "sigDeadline", type: "uint256" },
  ],
} as const;

export const IOU_STATUS = [
  "None",
  "Open",
  "Repaid",
  "Defaulted",
  "GuarantorDue",
  "GuarantorPaid",
  "GuarantorDefaulted",
] as const;
export type IouStatus = (typeof IOU_STATUS)[number];

export const IOU_STATUS_LABEL: Record<IouStatus, string> = {
  None: "none",
  Open: "open",
  Repaid: "repaid",
  Defaulted: "defaulted",
  GuarantorDue: "defaulted, awaiting guarantor payment",
  GuarantorPaid: "paid by guarantor",
  GuarantorDefaulted: "guarantor defaulted",
};

export interface Iou {
  id: bigint;
  buyer: Address;
  creditor: Address;
  guarantor: Address;
  amount: bigint;
  openedAt: bigint;
  dueAt: bigint;
  guarantorDueAt: bigint;
  status: IouStatus;
}

export const sameAddr = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** A payment a creditor recorded for an agent, as the contract emitted it (PrepaidRecorded or Repaid) */
export interface PaymentRecord {
  kind: "prepaid" | "repayment";
  buyer: Address;
  creditor: Address;
  amountRaw: bigint;
  /** Whether the contract counted it as on time. A prepayment always is */
  onTime: boolean;
  paymentRef: Hex;
  /** For a repayment: the IOU it repaid and that IOU's guarantor (zero address when it had none) */
  iouId?: bigint;
  guarantor?: Address;
  tx: Hex;
  block: bigint;
}

/** Public RPCs refuse a wide block range in one log query (HSK testnet: 2,000 blocks pass, 10,000 do not) */
const EVENT_CHUNK = 2000n;

/**
 * The block a ledger was deployed in: LEDGER_FROM_BLOCK, the list of published ledgers (contracts/deployments.json),
 * or the deployment record forge left behind.
 * Event scans start here. undefined when neither is available.
 */
export function deployBlockOf(chainId: number, address: string): bigint | undefined {
  if (process.env.LEDGER_FROM_BLOCK) return BigInt(process.env.LEDGER_FROM_BLOCK);
  // The published ledgers are listed in a tracked file, so a fresh clone can read them too
  const known = path.join("contracts", "deployments.json");
  if (existsSync(known)) {
    try {
      const byAddress = JSON.parse(readFileSync(known, "utf8"))[String(chainId)]?.ledgers ?? {};
      const hit = Object.entries(byAddress).find(([a]) => sameAddr(a, address));
      if (hit) return BigInt(hit[1] as number);
    } catch {
      /* fall through to the deployment records */
    }
  }
  const dir = path.join("contracts", "broadcast", "Deploy.s.sol", String(chainId));
  if (!existsSync(dir)) return undefined;
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".json"))) {
    try {
      const run = JSON.parse(readFileSync(path.join(dir, f), "utf8"));
      const r = (run.receipts ?? []).find((x: any) => x.contractAddress && sameAddr(x.contractAddress, address));
      if (r) return BigInt(r.blockNumber);
    } catch {
      /* not a deployment record */
    }
  }
  return undefined;
}

export class Ledger {
  private constructor(
    readonly rpcUrl: string,
    readonly address: Address,
    readonly chain: Chain,
    readonly pub: PublicClient,
  ) {}

  /** Events read so far and the next block to read. Kept for the life of this object */
  private scan?: { next: bigint; logs: any[] };
  private scanning: Promise<unknown> = Promise.resolve();

  get chainId() {
    return this.chain.id;
  }
  get isAnvil() {
    return this.chain.id === ANVIL_CHAIN_ID;
  }

  private static async chainOf(rpcUrl: string): Promise<{ chain: Chain; pub: PublicClient }> {
    const probe = createPublicClient({ transport: http(rpcUrl) });
    const id = await probe.getChainId();
    const chain = defineChain({
      id,
      name: id === 177 ? "HashKey Chain" : id === 133 ? "HashKey Chain Testnet" : id === ANVIL_CHAIN_ID ? "anvil" : `chain-${id}`,
      nativeCurrency: { name: "HSK", symbol: "HSK", decimals: 18 },
      rpcUrls: { default: { http: [rpcUrl] } },
    });
    const pub = createPublicClient({
      chain,
      transport: http(rpcUrl),
      pollingInterval: id === ANVIL_CHAIN_ID ? 50 : 1500,
    });
    return { chain, pub };
  }

  static async connect(rpcUrl: string, address: Address): Promise<Ledger> {
    const { chain, pub } = await Ledger.chainOf(rpcUrl);
    const code = await pub.getCode({ address });
    if (!code || code === "0x") throw new Error(`There is no contract at ${address} (chainId ${chain.id}).`);
    return new Ledger(rpcUrl, address, chain, pub);
  }

  static async deploy(rpcUrl: string, deployer: LocalAccount, dayLength: bigint): Promise<Ledger> {
    const { chain, pub } = await Ledger.chainOf(rpcUrl);
    const wallet = createWalletClient({ account: deployer, chain, transport: http(rpcUrl) });
    const hash = await wallet.deployContract({ abi: ledgerAbi, bytecode: ledgerBytecode as Hex, args: [dayLength] });
    const receipt = await pub.waitForTransactionReceipt({ hash });
    if (!receipt.contractAddress) throw new Error("Deployment failed: there is no contract address.");
    return new Ledger(rpcUrl, receipt.contractAddress, chain, pub);
  }

  // ---------------------------------------------------------------- Reads

  private read<T>(functionName: string, args: readonly unknown[] = []): Promise<T> {
    return this.pub.readContract({ address: this.address, abi: ledgerAbi, functionName, args } as any) as Promise<T>;
  }

  async scoreOf(agent: Address, creditors: readonly Address[]): Promise<number> {
    return Number(await this.read<bigint>("scoreOf", [agent, creditors]));
  }
  async scoreAll(agent: Address): Promise<number> {
    return Number(await this.read<bigint>("scoreAll", [agent]));
  }
  async statsOf(agent: Address, creditors: readonly Address[]): Promise<Stats> {
    return toStats(await this.read<any>("statsOf", [agent, creditors]));
  }
  async statsAll(agent: Address): Promise<Stats> {
    return toStats(await this.read<any>("statsAll", [agent]));
  }
  outstandingOf(agent: Address): Promise<bigint> {
    return this.read<bigint>("outstandingOf", [agent]);
  }
  dayLength(): Promise<bigint> {
    return this.read<bigint>("dayLength");
  }
  iouCount(): Promise<bigint> {
    return this.read<bigint>("iouCount");
  }
  async getIOU(id: bigint): Promise<Iou> {
    const r = await this.read<any>("getIOU", [id]);
    return {
      id,
      buyer: r.buyer,
      creditor: r.creditor,
      guarantor: r.guarantor,
      amount: r.amount,
      openedAt: BigInt(r.openedAt),
      dueAt: BigInt(r.dueAt),
      guarantorDueAt: BigInt(r.guarantorDueAt),
      status: IOU_STATUS[Number(r.status)] ?? "None",
    };
  }
  async allIOUs(): Promise<Iou[]> {
    const n = await this.iouCount();
    const out: Iou[] = [];
    for (let i = 1n; i <= n; i++) out.push(await this.getIOU(i));
    return out;
  }
  /** Current time on the chain (latest block timestamp) */
  async now(): Promise<bigint> {
    return (await this.pub.getBlock({ blockTag: "latest" })).timestamp;
  }

  /**
   * Every event of this ledger, read from the deploy block on. The first call scans the whole range a chunk at a time;
   * later calls read only the blocks added since. Calls are queued, so two readers never scan the same range twice.
   */
  events(): Promise<any[]> {
    const run = this.scanning.then(async () => {
      // No cached block number: a record written a moment ago must be in the scan
      const latest = await this.pub.getBlockNumber({ cacheTime: 0 });
      if (!this.scan) {
        const from = this.isAnvil ? 0n : deployBlockOf(this.chainId, this.address);
        if (from === undefined) {
          throw new Error(`The deploy block of ledger ${this.address} is not known. Set LEDGER_FROM_BLOCK so that its events can be read.`);
        }
        this.scan = { next: from, logs: [] };
      }
      const scan = this.scan;
      while (scan.next <= latest) {
        const to = scan.next + EVENT_CHUNK - 1n < latest ? scan.next + EVENT_CHUNK - 1n : latest;
        const part = await this.pub.getContractEvents({ address: this.address, abi: ledgerAbi, fromBlock: scan.next, toBlock: to });
        scan.logs.push(...part);
        scan.next = to + 1n;
      }
      return scan.logs;
    });
    this.scanning = run.catch(() => undefined);
    return run;
  }

  /** Every payment record on the ledger (prepayments and repayments), in the order they were written */
  async paymentRecords(): Promise<PaymentRecord[]> {
    const logs = await this.events();
    const guarantorOf = new Map<string, Address>();
    for (const l of logs) if (l.eventName === "IOUOpened") guarantorOf.set(String(l.args.iouId), l.args.guarantor as Address);
    const out: PaymentRecord[] = [];
    for (const l of logs) {
      const base = { buyer: l.args.buyer as Address, creditor: l.args.creditor as Address, amountRaw: l.args.amount as bigint, paymentRef: l.args.paymentRef as Hex, tx: l.transactionHash as Hex, block: l.blockNumber as bigint };
      if (l.eventName === "PrepaidRecorded") out.push({ kind: "prepaid", onTime: true, ...base });
      else if (l.eventName === "Repaid") {
        const iouId = l.args.iouId as bigint;
        out.push({ kind: "repayment", onTime: Boolean(l.args.onTime), iouId, guarantor: guarantorOf.get(String(iouId)) ?? ZERO_ADDRESS, ...base });
      }
    }
    return out;
  }

  // ---------------------------------------------------------------- Signing

  domain() {
    return { name: "CreditLedger", version: "1", chainId: this.chain.id, verifyingContract: this.address } as const;
  }

  /** Signs the IOU terms with EIP-712 (the buyer and the guarantor sign the same terms). */
  signTerms(account: LocalAccount, terms: Terms): Promise<Hex> {
    return account.signTypedData({
      domain: this.domain(),
      types: TERMS_TYPES,
      primaryType: "IOUTerms",
      message: terms,
    });
  }

  // ---------------------------------------------------------------- Writes

  /** A handle that writes records in the name of account */
  as(account: LocalAccount): LedgerWriter {
    return new LedgerWriter(this, account);
  }

  /** anvil only: moves time forward */
  async increaseTime(seconds: number): Promise<void> {
    if (!this.isAnvil) throw new Error("increaseTime can only be used on anvil.");
    await this.pub.request({ method: "evm_increaseTime", params: [seconds] } as any);
    await this.pub.request({ method: "evm_mine", params: [] } as any);
  }
}

export class LedgerWriter {
  private wallet;
  constructor(
    readonly ledger: Ledger,
    readonly account: LocalAccount,
  ) {
    this.wallet = createWalletClient({ account, chain: ledger.chain, transport: http(ledger.rpcUrl) });
  }

  /** Transactions from the same wallet are sent one at a time (sent at the same time, their nonces collide) */
  private queue: Promise<unknown> = Promise.resolve();

  private sendTx(functionName: string, args: readonly unknown[]) {
    const run = this.queue.then(() => this.sendTxNow(functionName, args));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async sendTxNow(functionName: string, args: readonly unknown[]) {
    // Simulate first to get the revert reason
    const { request } = await this.ledger.pub.simulateContract({
      account: this.account,
      address: this.ledger.address,
      abi: ledgerAbi,
      functionName,
      args,
    } as any);
    const hash = await this.wallet.writeContract(request as any);
    const receipt = await this.ledger.pub.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") throw new Error(`${functionName} transaction failed: ${hash}`);
    return { hash, receipt };
  }

  private async send(functionName: string, args: readonly unknown[]): Promise<Hex> {
    return (await this.sendTx(functionName, args)).hash;
  }

  recordPrepaid(buyer: Address, amount: bigint, paymentRef: Hex) {
    return this.send("recordPrepaid", [buyer, amount, paymentRef]);
  }

  async openIOU(terms: Terms, buyerSig: Hex, guarantorSig: Hex = "0x"): Promise<{ hash: Hex; iouId: bigint }> {
    const { hash, receipt } = await this.sendTx("openIOU", [terms, buyerSig, guarantorSig]);
    const [opened] = parseEventLogs({ abi: ledgerAbi, eventName: "IOUOpened", logs: receipt.logs });
    if (!opened) throw new Error("The IOUOpened event was not found.");
    return { hash, iouId: (opened.args as { iouId: bigint }).iouId };
  }

  recordRepayment(iouId: bigint, paymentRef: Hex) {
    return this.send("recordRepayment", [iouId, paymentRef]);
  }
  markDefault(iouId: bigint) {
    return this.send("markDefault", [iouId]);
  }
  recordGuarantorPayment(iouId: bigint, paymentRef: Hex) {
    return this.send("recordGuarantorPayment", [iouId, paymentRef]);
  }
  markGuarantorDefault(iouId: bigint) {
    return this.send("markGuarantorDefault", [iouId]);
  }
}

function toStats(r: any): Stats {
  return {
    qualifiedCount: Number(r.qualifiedCount),
    creditorCount: Number(r.creditorCount),
    paidTotal: BigInt(r.paidTotal),
    paidCount: Number(r.paidCount),
    guaranteeSuccess: Number(r.guaranteeSuccess),
    late: Number(r.late),
    guarantorPaid: Number(r.guarantorPaid),
    defaults: Number(r.defaults),
    outstanding: BigInt(r.outstanding),
  };
}
