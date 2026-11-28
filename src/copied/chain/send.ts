import {
  type AddressLookupTableAccount,
  ComputeBudgetProgram,
  type Connection,
  type Keypair,
  type PublicKey,
  type TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import bs58 from "bs58";

export interface TxRequest {
  /** What the transaction does, e.g. `perp`, `swap`; shown in the command's report. */
  label: string;
  ixs: TransactionInstruction[];
  lookupTables?: AddressLookupTableAccount[];
  computeUnits?: number;
}

export type TxOutcome =
  | { kind: "confirmed"; signature: string; slot: number }
  | { kind: "dryRun"; logs: string[]; unitsConsumed: number }
  /** `mayLand`: the transaction was sent and its status could never be read; it may still land. */
  | { kind: "failed"; signature?: string; error: string; mayLand?: boolean };

export type TxStatus = { state: "pending" } | { state: "confirmed"; slot: number } | { state: "failed"; error: string };

/** The chain calls the send pipeline needs; `connectionIo` adapts a web3.js Connection. */
export interface ChainIo {
  latestBlockhash(): Promise<{ blockhash: string; lastValidBlockHeight: number }>;
  priorityFeeMicroLamports(writable: PublicKey[]): Promise<number>;
  simulate(tx: VersionedTransaction): Promise<{ err: unknown; logs: string[]; unitsConsumed: number }>;
  send(raw: Uint8Array): Promise<string>;
  status(signature: string): Promise<TxStatus>;
  blockHeight(): Promise<number>;
  sleep(ms: number): Promise<void>;
}

export interface SendCtx {
  io: ChainIo;
  signer: Keypair;
  /** Simulate only: never sign and send (R21). */
  dryRun: boolean;
  confirmTimeoutMs?: number;
}

const DEFAULT_COMPUTE_UNITS = 1_400_000;
const POLL_MS = 2_000;
const CONFIRM_TIMEOUT_MS = 90_000;
const EXPIRY_RECHECKS = 3;

function compile(payer: PublicKey, blockhash: string, units: number, microLamports: number, req: TxRequest): VersionedTransaction {
  return new VersionedTransaction(
    new TransactionMessage({
      payerKey: payer,
      recentBlockhash: blockhash,
      instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports }), ...req.ixs],
    }).compileToV0Message(req.lookupTables ?? []),
  );
}

/** The most useful line of a failed simulation: the program's own error if it logged one. */
function simError(err: unknown, logs: string[]): string {
  const line = [...logs].reverse().find((l) => /Error Code|Error Message|custom program error|failed:/.test(l));
  return `${line ?? "simulation failed"} (${typeof err === "string" ? err : JSON.stringify(err)})`;
}

/**
 * Builds, simulates (R20) and sends one transaction. Order: fee and blockhash → simulate →
 * (dry-run stops here) → sign and send → poll until confirmed, failed, expired or timed out.
 */
export async function sendTx(ctx: SendCtx, req: TxRequest): Promise<TxOutcome> {
  const { io, signer } = ctx;
  const payer = signer.publicKey;
  const writable = [payer, ...req.ixs.flatMap((ix) => ix.keys.filter((k) => k.isWritable).map((k) => k.pubkey))].slice(0, 128);
  const [microLamports, first] = await Promise.all([io.priorityFeeMicroLamports(writable), io.latestBlockhash()]);
  const limit = req.computeUnits ?? DEFAULT_COMPUTE_UNITS;

  const sim = await io.simulate(compile(payer, first.blockhash, limit, microLamports, req));
  if (sim.err) return { kind: "failed", error: simError(sim.err, sim.logs) };
  if (ctx.dryRun) return { kind: "dryRun", logs: sim.logs, unitsConsumed: sim.unitsConsumed };

  const units = Math.min(limit, Math.ceil(sim.unitsConsumed * 1.2) + 10_000);
  const { blockhash, lastValidBlockHeight } = await io.latestBlockhash();
  const tx = compile(payer, blockhash, units, microLamports, req);
  tx.sign([signer]);
  const signature = bs58.encode(tx.signatures[0]!);
  const raw = tx.serialize();
  const resend = async () => {
    try {
      await io.send(raw);
    } catch {
      // a send error says nothing about whether the bytes already reached a leader
    }
  };
  await resend();

  const settled = (s: TxStatus): TxOutcome | null =>
    s.state === "confirmed" ? { kind: "confirmed", signature, slot: s.slot } : s.state === "failed" ? { kind: "failed", signature, error: s.error } : null;
  // A transaction is given up only once its blockhash has expired (it can no longer land), however long
  // that takes. The timeout applies only while nothing can be read; then the outcome is flagged mayLand.
  const deadline = Date.now() + (ctx.confirmTimeoutMs ?? CONFIRM_TIMEOUT_MS);
  for (;;) {
    try {
      const s = await io.status(signature);
      const done = settled(s);
      if (done) return done;
      if ((await io.blockHeight()) > lastValidBlockHeight) {
        // a status read can lag the height read (different nodes): look again before calling it dead
        let late: TxStatus = s;
        for (let i = 0; i < EXPIRY_RECHECKS && late.state === "pending"; i++) {
          await io.sleep(POLL_MS);
          late = await io.status(signature);
        }
        return settled(late) ?? { kind: "failed", signature, error: "blockhash expired before the transaction landed" };
      }
    } catch {
      // an unreadable status is not an outcome
      if (Date.now() >= deadline) return { kind: "failed", signature, error: "could not read the transaction's status before the timeout", mayLand: true };
    }
    await io.sleep(POLL_MS);
    await resend();
  }
}

const MIN_MICRO_LAMPORTS = 1_000;
const PRIORITY_CAP: Record<"low" | "medium" | "high", [number, number]> = { low: [0.5, 5_000], medium: [0.75, 20_000], high: [0.9, 100_000] };

/** Picks a compute-unit price from recent fees paid on the same writable accounts. */
export function selectPriorityFee(samples: number[], level: "low" | "medium" | "high"): number {
  const sorted = samples.filter((f) => Number.isSafeInteger(f) && f >= 0).sort((a, b) => a - b);
  const [p, cap] = PRIORITY_CAP[level];
  const picked = sorted.length === 0 ? MIN_MICRO_LAMPORTS : sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]!;
  return Math.max(MIN_MICRO_LAMPORTS, Math.min(cap, picked));
}

export function connectionIo(conn: Connection, level: "low" | "medium" | "high" = "high"): ChainIo {
  return {
    latestBlockhash: () => conn.getLatestBlockhash("confirmed"),
    priorityFeeMicroLamports: async (writable) => {
      try {
        const fees = await conn.getRecentPrioritizationFees({ lockedWritableAccounts: writable });
        return selectPriorityFee(fees.map((f) => f.prioritizationFee), level);
      } catch {
        return MIN_MICRO_LAMPORTS;
      }
    },
    simulate: async (tx) => {
      const r = await conn.simulateTransaction(tx, { sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed" });
      return { err: r.value.err, logs: r.value.logs ?? [], unitsConsumed: r.value.unitsConsumed ?? DEFAULT_COMPUTE_UNITS };
    },
    send: (raw) => conn.sendRawTransaction(raw, { skipPreflight: true, maxRetries: 0 }),
    status: async (signature) => {
      const s = (await conn.getSignatureStatuses([signature], { searchTransactionHistory: true })).value[0];
      if (!s) return { state: "pending" };
      if (s.err) return { state: "failed", error: JSON.stringify(s.err) };
      return s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized" ? { state: "confirmed", slot: s.slot } : { state: "pending" };
    },
    blockHeight: () => conn.getBlockHeight("confirmed"),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  };
}
