import { type AccountMeta, PublicKey, type TransactionInstruction } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { USDC_MINT } from "../constants.js";
import { type VaultProgram, configPda, strategyPda } from "../vault/program.js";

/** Who is building: the vault, its deposit mint, the signer, and the signer's delegate account (null for the authority). */
export interface IxCtx {
  program: VaultProgram;
  vault: PublicKey;
  depositMint: PublicKey;
  signer: PublicKey;
  delegate: PublicKey | null;
}

export const USDC = new PublicKey(USDC_MINT);
export const writable = (pubkey: PublicKey): AccountMeta => ({ pubkey, isSigner: false, isWritable: true });
export const readonly = (pubkey: PublicKey): AccountMeta => ({ pubkey, isSigner: false, isWritable: false });

export const vaultAta = (c: Pick<IxCtx, "vault">, mint: PublicKey, tokenProgram: PublicKey = TOKEN_PROGRAM_ID) =>
  getAssociatedTokenAddressSync(mint, c.vault, true, tokenProgram);

/** Accounts every instruction shares. */
export const base = (c: IxCtx) => ({ authority: c.signer, config: configPda(), vault: c.vault, delegate: c.delegate });

/** The `strategy_x` / `strategy_y` style account: the mint's Jupiter strategy, or none for the deposit mint. */
export const pairStrategy = (c: Pick<IxCtx, "vault" | "depositMint">, mint: PublicKey) =>
  mint.equals(c.depositMint) ? null : strategyPda(c.vault, mint);

/** Every non-deposit mint the vault holds needs this before it counts in NAV. */
export const jupiterInitStrategyIx = (c: IxCtx, mint: PublicKey): Promise<TransactionInstruction> =>
  c.program.methods
    .jupiterInitializeStrategy()
    .accountsPartial({ ...base(c), destinationMint: mint })
    .instruction();

/** Closes an emptied Jupiter strategy and the vault's token account for that mint. */
export const closeJupiterStrategyIx = (c: IxCtx, mint: PublicKey, tokenProgram: PublicKey): Promise<TransactionInstruction> =>
  c.program.methods
    .vaultCloseStrategy()
    .accountsPartial({ ...base(c), strategy: strategyPda(c.vault, mint) })
    .remainingAccounts([writable(vaultAta(c, mint, tokenProgram)), readonly(tokenProgram), readonly(mint)])
    .instruction();

/** Phoenix collateral and DLMM bids move through the vault's USDC ATA; a non-USDC vault may not have one yet. */
export const usdcAtaIx = (c: IxCtx): TransactionInstruction[] =>
  c.depositMint.equals(USDC) ? [] : [createAssociatedTokenAccountIdempotentInstruction(c.signer, vaultAta(c, USDC), c.vault, USDC, TOKEN_PROGRAM_ID)];
