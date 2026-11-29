import type { AccountMeta, PublicKey } from "@solana/web3.js";
import { type VaultProgram, configPda } from "./program.js";

/** Who is building: the vault, the signer, and the signer's delegate account (null for the authority). */
export interface IxCtx {
  program: VaultProgram;
  vault: PublicKey;
  signer: PublicKey;
  delegate: PublicKey | null;
}

export const writable = (pubkey: PublicKey): AccountMeta => ({ pubkey, isSigner: false, isWritable: true });

/** Accounts every vault instruction shares. */
export const base = (c: IxCtx) => ({ authority: c.signer, config: configPda(), vault: c.vault, delegate: c.delegate });
