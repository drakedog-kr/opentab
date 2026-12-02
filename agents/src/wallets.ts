/** One wallet per role. Keys are read from .env. Only on anvil (chainId 31337) are the public test keys used instead. */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { isAddress, type Address, type Hex, type LocalAccount } from "viem";
import { privateKeyToAccount } from "viem/accounts";

/** The public test keys anvil provides by default. Never use them for real funds. */
const ANVIL_KEYS: Hex[] = [
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
  "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a",
  "0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba",
];

export const ROLES = ["DEPLOYER_KEY", "SELLER_CONSERVATIVE_KEY", "SELLER_AGGRESSIVE_KEY", "BUYER_A_KEY", "BUYER_B_KEY", "FAKE_SELLER_KEY"] as const;
export type Role = (typeof ROLES)[number];

export interface Wallets {
  deployer: LocalAccount;
  conservative: LocalAccount;
  aggressive: LocalAccount;
  A: LocalAccount;
  B: LocalAccount;
  fake: LocalAccount;
}

export function loadWallets(isAnvil: boolean, optional: Role[] = []): Wallets {
  const acct = (role: Role, i: number): LocalAccount => {
    const key = process.env[role]?.trim();
    if (key) return privateKeyToAccount((key.startsWith("0x") ? key : `0x${key}`) as Hex);
    // On anvil, or for a role that is optional, fill the slot with a public test key
    if (isAnvil || optional.includes(role)) return privateKeyToAccount(ANVIL_KEYS[i]!);
    throw new Error(`${role} is missing from .env. On a chain other than anvil, test-only wallet keys are required.`);
  };
  const [deployer, conservative, aggressive, A, B, fake] = ROLES.map((r, i) => acct(r, i)) as [
    LocalAccount,
    LocalAccount,
    LocalAccount,
    LocalAccount,
    LocalAccount,
    LocalAccount,
  ];
  return { deployer, conservative, aggressive, A, B, fake };
}

export const STATE_FILE = ".opentab-state.json";

export type RoleAddresses = Record<"conservative" | "aggressive" | "A" | "B" | "fake", { address: Address }>;

/**
 * Public addresses of the roles on a chain with published ledgers (contracts/deployments.json).
 * They are enough to read a ledger without any key. Nothing can be signed with them.
 */
export function publishedAddresses(chainId: number): RoleAddresses | undefined {
  const file = path.join("contracts", "deployments.json");
  if (!existsSync(file)) return undefined;
  try {
    const w = JSON.parse(readFileSync(file, "utf8"))[String(chainId)]?.wallets;
    if (!w) return undefined;
    const roles = ["conservative", "aggressive", "A", "B", "fake"] as const;
    if (!roles.every((r) => typeof w[r] === "string" && isAddress(w[r]))) return undefined;
    return Object.fromEntries(roles.map((r) => [r, { address: w[r] as Address }])) as RoleAddresses;
  } catch {
    return undefined;
  }
}
