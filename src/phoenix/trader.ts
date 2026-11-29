import { createHash } from "node:crypto";
import { type AccountInfo, type Connection, PublicKey, TransactionInstruction, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { PHOENIX_GLOBAL_CONFIG, PHOENIX_LOG_AUTHORITY, PHOENIX_PROGRAM_ID } from "./accounts.js";
import type { PhoenixExchange } from "./ix.js";

const UPDATE_TRADER_STATE = createHash("sha256").update("global:update_trader_state").digest().subarray(0, 8);

/** Phoenix's permissionless UpdateTraderState: settles a trader's live state into its account. */
export const updateTraderStateIx = (trader: PublicKey, ex: Pick<PhoenixExchange, "perpAssetMap" | "tail">) =>
  new TransactionInstruction({
    programId: PHOENIX_PROGRAM_ID,
    data: Buffer.from(UPDATE_TRADER_STATE),
    keys: [
      { pubkey: PHOENIX_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: PHOENIX_LOG_AUTHORITY, isSigner: false, isWritable: false },
      { pubkey: PHOENIX_GLOBAL_CONFIG, isSigner: false, isWritable: false },
      { pubkey: trader, isSigner: false, isWritable: true },
      { pubkey: ex.perpAssetMap, isSigner: false, isWritable: false },
      ...ex.tail,
    ],
  });

/**
 * The trader account as it is once settled. While a trader is active ("hot"), Phoenix applies fills to
 * its live state and writes them into the account only when the trader is settled or evicted, so the
 * stored account can be minutes behind. This simulates UpdateTraderState (never signed, never sent) and
 * returns the account as the simulation leaves it. Throws if the simulation fails: there is no fallback
 * to the stored account.
 */
export async function readSettledTrader(conn: Connection, trader: PublicKey, ex: Pick<PhoenixExchange, "perpAssetMap" | "tail">, payer: PublicKey, minContextSlot?: number) {
  const message = new TransactionMessage({ payerKey: payer, recentBlockhash: PublicKey.default.toBase58(), instructions: [updateTraderStateIx(trader, ex)] }).compileToV0Message();
  const r = await conn.simulateTransaction(new VersionedTransaction(message), {
    sigVerify: false,
    replaceRecentBlockhash: true,
    commitment: "confirmed",
    // never read the position from a node older than the book it is checked against
    ...(minContextSlot ? { minContextSlot } : {}),
    accounts: { encoding: "base64", addresses: [trader.toBase58()] },
  });
  const a = r.value.accounts?.[0];
  if (r.value.err || !a) throw new Error(`Phoenix trader settle simulation failed: ${JSON.stringify(r.value.err ?? "no account returned")}`);
  const info: AccountInfo<Buffer> = { data: Buffer.from(a.data[0]!, "base64"), owner: new PublicKey(a.owner), lamports: a.lamports, executable: a.executable };
  return { info, slot: r.context.slot };
}
