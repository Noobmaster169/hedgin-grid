import { AnchorProvider, Program, type Wallet } from "@coral-xyz/anchor";
import { type Connection, Keypair, PublicKey } from "@solana/web3.js";
import { HEDGE_VAULT_PROGRAM_ID } from "../constants.js";
import idl from "../idl/hedge_vault.json" with { type: "json" };
import type { HedgeVault } from "../idl/hedge_vault.js";

export const PROGRAM_ID = new PublicKey(HEDGE_VAULT_PROGRAM_ID);

// Instructions are built with Anchor but signed by the bot's own pipeline; this wallet never signs.
const readonlyWallet: Wallet = {
  publicKey: Keypair.generate().publicKey,
  payer: undefined as never,
  signTransaction: () => Promise.reject(new Error("read-only provider cannot sign")),
  signAllTransactions: () => Promise.reject(new Error("read-only provider cannot sign")),
};

export type VaultProgram = Program<HedgeVault>;

export function getProgram(conn: Connection): VaultProgram {
  return new Program(idl as HedgeVault, new AnchorProvider(conn, readonlyWallet, { commitment: "confirmed" }));
}

const find = (seeds: (Buffer | Uint8Array)[]) => PublicKey.findProgramAddressSync(seeds, PROGRAM_ID)[0];

export const configPda = () => find([Buffer.from("config")]);
export const delegatePda = (vault: PublicKey, authority: PublicKey) =>
  find([Buffer.from("delegate"), vault.toBuffer(), authority.toBuffer()]);
/** `protocolAccount` is the target mint (Jupiter), trader (Phoenix), limit order (DLMM) or obligation (Kamino). */
export const strategyPda = (vault: PublicKey, protocolAccount: PublicKey) =>
  find([Buffer.from("strategy"), vault.toBuffer(), protocolAccount.toBuffer()]);
export const swapAuthorityPda = (vault: PublicKey) => find([Buffer.from("swap_authority"), vault.toBuffer()]);
