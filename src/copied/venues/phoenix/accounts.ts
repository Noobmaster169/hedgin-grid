import { type AccountInfo, PublicKey } from "@solana/web3.js";

export const PHOENIX_PROGRAM_ID = new PublicKey("EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih");
export const PHOENIX_GLOBAL_CONFIG = new PublicKey("2zskx2iyCvb6Stg7RBZkt1f6MrF4dpYtMG3yMvKwqtUZ");
export const PHOENIX_LOG_AUTHORITY = new PublicKey("GdxfTLSsdSY37G6fZoYtdGDSfgFnbT2EmRpuePZxWShS");

// `sha256("account:<name>")[..8]`
export const TRADER_DISCRIMINATOR = Buffer.from([41, 97, 73, 105, 110, 214, 112, 9]);

export const findPhoenixPda = (seeds: Buffer[]) => PublicKey.findProgramAddressSync(seeds, PHOENIX_PROGRAM_ID)[0];

/** The cross-margin trader `(0, 0)` the vault program registers for a vault. */
export const phoenixTraderAddress = (vault: PublicKey) =>
  findPhoenixPda([Buffer.from("trader"), vault.toBuffer(), Buffer.from([0, 0])]);

export const isPhoenixAccount = (info: AccountInfo<Buffer>, discriminator?: Buffer) =>
  info.owner.equals(PHOENIX_PROGRAM_ID) && (!discriminator || info.data.subarray(0, 8).equals(discriminator));

/** Capability bits an onboarded trader holds: place market, deposit, withdraw. */
const TRADER_READY_FLAGS = (1 << 2) | (1 << 4) | (1 << 5);

export const isTraderReady = (info: AccountInfo<Buffer>) =>
  isPhoenixAccount(info, TRADER_DISCRIMINATOR) &&
  info.data.length >= 100 &&
  (info.data.readUInt32LE(96) & TRADER_READY_FLAGS) === TRADER_READY_FLAGS;
