import { type Connection, PublicKey } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { USDC_MINT } from "../constants.js";
import { isTraderReady, phoenixTraderAddress } from "../venues/phoenix/accounts.js";
import { configPda, delegatePda, getProgram, strategyPda } from "./program.js";

export type VaultStatus = "normal" | "paused" | "reduceOnly" | "frozen";
export type ProtocolStatus = "normal" | "paused" | "reduceOnly";
export type StrategyKind = "jupiter" | "dlmm" | "dlmmLimitOrder" | "phoenix" | "kamino" | "other";

export interface StrategyRef {
  address: PublicKey;
  kind: StrategyKind;
  /** The protocol account the strategy tracks (mint, position, trader, limit order, obligation). */
  target: PublicKey;
}

export interface VaultSnapshot {
  slot: number;
  vault: PublicKey;
  authority: PublicKey;
  depositMint: PublicKey;
  status: VaultStatus;
  protocolStatus: ProtocolStatus;
  /** The vault's USDC ATA; on a USDC vault this is the deposit ATA. */
  usdcAta: PublicKey;
  usdcBalance: bigint;
  signerIsAuthority: boolean;
  delegate: { exists: boolean; permissions: bigint; expiresAt: number };
  strategies: StrategyRef[];
  phoenixTraderReady: boolean;
  delegateSolLamports: bigint;
}

const VAULT_STATUSES: VaultStatus[] = ["normal", "paused", "reduceOnly", "frozen"];
const PROTOCOL_STATUSES: ProtocolStatus[] = ["normal", "paused", "reduceOnly"];

/** Anchor hands a `repr(u8)` enum back as a number or as `{ variant: {} }` depending on the account's serialization. */
export function enumVariant<T extends string>(value: unknown, variants: T[]): T {
  if (typeof value === "number") {
    const v = variants[value];
    if (v) return v;
  } else if (value && typeof value === "object") {
    const name = Object.keys(value)[0];
    const v = variants.find((x) => x.toLowerCase() === name?.toLowerCase());
    if (v) return v;
  }
  throw new Error(`Unknown enum value ${JSON.stringify(value)}`);
}

const STRATEGY_KINDS: Record<string, [StrategyKind, string]> = {
  jupiterSwap: ["jupiter", "targetMint"],
  meteoraDlmm: ["dlmm", "position"],
  phoenixPerp: ["phoenix", "traderAccount"],
  meteoraDlmmLimitOrder: ["dlmmLimitOrder", "limitOrder"],
  kaminoLend: ["kamino", "obligation"],
};

export function strategyRef(address: PublicKey, strategyType: Record<string, Record<string, PublicKey>>): StrategyRef {
  const [name, fields] = Object.entries(strategyType)[0] ?? [];
  const known = name ? STRATEGY_KINDS[name] : undefined;
  if (known && fields?.[known[1]]) return { address, kind: known[0], target: fields[known[1]]! };
  const first = fields ? Object.values(fields)[0] : undefined;
  return { address, kind: "other", target: first ?? PublicKey.default };
}

/** One consistent read of everything the bot needs to know about the vault and its signer. */
export async function readVaultSnapshot(conn: Connection, vault: PublicKey, signer: PublicKey): Promise<VaultSnapshot> {
  const program = getProgram(conn);
  const usdcAta = getAssociatedTokenAddressSync(new PublicKey(USDC_MINT), vault, true, TOKEN_PROGRAM_ID);
  const trader = phoenixTraderAddress(vault);
  const vaultAccount = await program.account.vault.fetch(vault);

  // a child vault's delegate may be registered on its parent
  const delegateKeys = [delegatePda(vault, signer)];
  if (!vaultAccount.parent.equals(PublicKey.default)) delegateKeys.push(delegatePda(vaultAccount.parent, signer));

  const keys = [configPda(), usdcAta, trader, signer, strategyPda(vault, trader), ...delegateKeys];
  const [{ context, value: infos }, strategyAccounts] = await Promise.all([
    conn.getMultipleAccountsInfoAndContext(keys, "confirmed"),
    program.account.strategy.all([{ memcmp: { offset: 8, bytes: vault.toBase58() } }]),
  ]);
  const [configInfo, ataInfo, traderInfo, signerInfo, phoenixStrategyInfo, ...delegateInfos] = infos;
  if (!configInfo) throw new Error("hedge_vault config account not found");
  const config = program.coder.accounts.decode("config", configInfo.data);

  let delegate = { exists: false, permissions: 0n, expiresAt: 0 };
  for (const info of delegateInfos) {
    if (!info) continue;
    const d = program.coder.accounts.decode("delegate", info.data);
    delegate = { exists: true, permissions: BigInt(d.permissions.toString()), expiresAt: Number(d.expiresAt.toString()) };
    break;
  }

  return {
    slot: context.slot,
    vault,
    authority: vaultAccount.authority,
    depositMint: vaultAccount.depositMint,
    status: enumVariant(vaultAccount.status, VAULT_STATUSES),
    protocolStatus: enumVariant(config.status, PROTOCOL_STATUSES),
    usdcAta,
    // token account layout: amount is a u64 at offset 64
    usdcBalance: ataInfo && ataInfo.data.length >= 72 ? ataInfo.data.readBigUInt64LE(64) : 0n,
    signerIsAuthority: vaultAccount.authority.equals(signer),
    delegate,
    strategies: strategyAccounts.map((s) =>
      strategyRef(s.publicKey, s.account.strategyType as unknown as Record<string, Record<string, PublicKey>>),
    ),
    phoenixTraderReady: !!traderInfo && isTraderReady(traderInfo) && !!phoenixStrategyInfo,
    delegateSolLamports: BigInt(signerInfo?.lamports ?? 0),
  };
}
