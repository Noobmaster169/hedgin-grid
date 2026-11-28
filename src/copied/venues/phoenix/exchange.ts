import { type AccountInfo, type Connection, PublicKey } from "@solana/web3.js";
import { writable } from "../../ix/common.js";
import type { PhoenixExchange } from "../../ix/phoenix.js";
import { PHOENIX_GLOBAL_CONFIG, findPhoenixPda, isPhoenixAccount } from "./accounts.js";

// `sha256("account:GlobalConfiguration")[..8]`
const GLOBAL_CONFIG_DISCRIMINATOR = Buffer.from([37, 146, 212, 210, 47, 136, 111, 20]);
const GLOBAL_CONFIG_LEN = 776;
const readKey = (data: Buffer, offset: number) => new PublicKey(data.subarray(offset, offset + 32));

export interface PhoenixGlobalConfig {
  canonicalMint: PublicKey;
  globalVault: PublicKey;
  perpAssetMap: PublicKey;
  globalTraderIndex: PublicKey;
  activeTraderBuffer: PublicKey;
  withdrawQueue: PublicKey;
}

export function parseGlobalConfig(info: AccountInfo<Buffer>): PhoenixGlobalConfig {
  if (!isPhoenixAccount(info, GLOBAL_CONFIG_DISCRIMINATOR) || info.data.length < GLOBAL_CONFIG_LEN) {
    throw new Error("phoenix_decode: global config");
  }
  return {
    canonicalMint: readKey(info.data, 296),
    globalVault: readKey(info.data, 328),
    perpAssetMap: readKey(info.data, 360),
    globalTraderIndex: readKey(info.data, 392),
    activeTraderBuffer: readKey(info.data, 424),
    withdrawQueue: readKey(info.data, 472),
  };
}

/**
 * A trader index's header followed by its arenas `PDA([seed, [i]])`. The count, header included, is
 * `min(u16@52, u16@54)` of the header; the program validates the same list.
 */
export function arenaAccounts(header: PublicKey, info: AccountInfo<Buffer>, seed: "global_trader_index" | "active_trader_buffer"): PublicKey[] {
  if (!isPhoenixAccount(info) || info.data.length < 56) throw new Error(`phoenix_decode: ${seed}`);
  const count = Math.min(info.data.readUInt16LE(52), info.data.readUInt16LE(54));
  if (count < 1) throw new Error(`phoenix_decode: ${seed} has no arenas`);
  return [header, ...Array.from({ length: count - 1 }, (_, i) => findPhoenixPda([Buffer.from(seed), Buffer.from([i + 1])]))];
}

/** 2 RPC: the global configuration, then both trader-index headers for the tail every CPI needs. */
export async function loadPhoenixExchange(conn: Connection): Promise<PhoenixExchange> {
  const info = await conn.getAccountInfo(PHOENIX_GLOBAL_CONFIG);
  if (!info) throw new Error("Phoenix global config not found");
  const config = parseGlobalConfig(info);
  const [gti, atb] = await conn.getMultipleAccountsInfo([config.globalTraderIndex, config.activeTraderBuffer]);
  if (!gti || !atb) throw new Error("Phoenix trader index not found");
  return {
    canonicalMint: config.canonicalMint,
    globalVault: config.globalVault,
    perpAssetMap: config.perpAssetMap,
    withdrawQueue: config.withdrawQueue,
    tail: [...arenaAccounts(config.globalTraderIndex, gti, "global_trader_index"), ...arenaAccounts(config.activeTraderBuffer, atb, "active_trader_buffer")].map(writable),
  };
}
