/** 역할별 지갑. 키는 .env에서 읽는다. anvil(chainId 31337)에서만 공개 테스트 키로 대신한다. */
import type { Hex, LocalAccount } from "viem";
import { privateKeyToAccount } from "viem/accounts";

/** anvil이 기본으로 주는 공개 테스트 키. 실제 자금에 절대 쓰지 않는다. */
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
    // anvil이거나, 없어도 되는 역할이면 공개 테스트 키로 자리를 채운다
    if (isAnvil || optional.includes(role)) return privateKeyToAccount(ANVIL_KEYS[i]!);
    throw new Error(`${role}가 .env에 없습니다. anvil이 아닌 체인에서는 테스트 전용 지갑 키가 필요합니다.`);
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
