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
  /** What the transaction does: `place`, `cancel` or `close`. */
  label: string;
  ixs: TransactionInstruction[];
  lookupTables?: AddressLookupTableAccount[];
  computeUnits?: number;
  /**
   * Send without simulating first when a transaction of this shape was simulated before (see HotPath).
   * For a fill's counter order: the wait before it reaches a leader is what the grid's speed is made of.
   */
  fast?: boolean;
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
  /** Simulate only: never sign and send. */
  dryRun: boolean;
  confirmTimeoutMs?: number;
  /** What is already known, so a send needs fewer calls first; without it every send asks for everything. */
  hot?: HotPath;
  /**
   * Awaited once the transaction is signed and before its first send: the caller records the signature
   * (the store's `order_tx`), with the compute units and unit price it was built with, and whether it went
   * without simulating (`fast`). A throw from it sends nothing and rejects the send.
   */
  onSigned?: (info: { signature: string; computeUnits: number; microLamports: number; fast: boolean }) => Promise<void>;
}

const FEE_TTL_MS = 60_000;
/** A streamed blockhash is used only this fresh: far inside its ~60 s life, so the transaction has time to land. */
const BLOCKHASH_MAX_AGE_MS = 20_000;
/** A blockhash can be used for 150 blocks after its own. */
const BLOCKHASH_LIFE_BLOCKS = 150;
/** Compute units over the last simulation of the same shape, for a send that skips simulating. */
const FAST_UNITS_MARGIN = 1.3;

/**
 * What the bot already knows that a send would otherwise ask the RPC for: the latest blockhash (from the
 * fill stream's block updates, free), the priority fee for a set of accounts (kept a minute), and the
 * compute units the last simulation of each transaction shape used. With all three, a `fast` request goes
 * from "decided" to "sent" with no RPC call in between.
 */
export class HotPath {
  private block: { blockhash: string; lastValidBlockHeight: number; at: number } | null = null;
  private fees = new Map<string, { microLamports: number; at: number }>();
  private units = new Map<string, number>();
  private nonce = 0;

  constructor(private readonly now: () => number = Date.now) {}

  /** A confirmed block, as the stream reports it. */
  noteBlock(blockhash: string, blockHeight: number) {
    if (!blockhash || !(blockHeight > 0)) return;
    this.block = { blockhash, lastValidBlockHeight: blockHeight + BLOCKHASH_LIFE_BLOCKS, at: this.now() };
  }

  /** The streamed blockhash while it is fresh; null when the stream is down or behind. */
  blockhash(): { blockhash: string; lastValidBlockHeight: number } | null {
    const b = this.block;
    return b && this.now() - b.at <= BLOCKHASH_MAX_AGE_MS ? { blockhash: b.blockhash, lastValidBlockHeight: b.lastValidBlockHeight } : null;
  }

  fee(key: string): number | null {
    const f = this.fees.get(key);
    return f && this.now() - f.at <= FEE_TTL_MS ? f.microLamports : null;
  }

  setFee(key: string, microLamports: number) {
    this.fees.set(key, { microLamports, at: this.now() });
  }

  unitsFor(shape: string): number | null {
    return this.units.get(shape) ?? null;
  }

  setUnits(shape: string, units: number) {
    this.units.set(shape, units);
  }

  /** After an unsimulated transaction failed: the next one of this shape simulates again. */
  forget(shape: string) {
    this.units.delete(shape);
  }

  /**
   * 0–99, added to the compute-unit price so two transactions with the same instructions and blockhash
   * (the same counter order twice within a slot) still get different signatures.
   */
  nextNonce(): number {
    this.nonce = (this.nonce + 1) % 100;
    return this.nonce;
  }
}

const DEFAULT_COMPUTE_UNITS = 1_400_000;
const POLL_MS = 2_000;
/** The first status polls come quickly: a transaction usually confirms within a second or two. */
const FIRST_POLLS_MS = [500, 500, 1_000, 1_000];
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
 * Builds, simulates and sends one transaction. Order: fee and blockhash → simulate → (dry-run stops
 * here) → sign → `onSigned` → send → poll until confirmed, failed, expired or timed out. A `fast` request whose
 * shape was simulated before skips the simulation, and with a streamed blockhash and a remembered fee
 * it is sent with no RPC call first (see HotPath).
 */
export async function sendTx(ctx: SendCtx, req: TxRequest): Promise<TxOutcome> {
  const { io, signer, hot } = ctx;
  const payer = signer.publicKey;
  const writable = [payer, ...req.ixs.flatMap((ix) => ix.keys.filter((k) => k.isWritable).map((k) => k.pubkey))].slice(0, 128);
  const feeKey = [...new Set(writable.map((k) => k.toBase58()))].sort().join(",");
  const shape = `${req.label}:${req.ixs.length}`;
  const limit = req.computeUnits ?? DEFAULT_COMPUTE_UNITS;
  const fee = async () => {
    const known = hot?.fee(feeKey);
    if (known != null) return known;
    const f = await io.priorityFeeMicroLamports(writable);
    hot?.setFee(feeKey, f);
    return f;
  };

  const knownUnits = req.fast && !ctx.dryRun ? (hot?.unitsFor(shape) ?? null) : null;
  let microLamports: number;
  let units: number;
  if (knownUnits !== null) {
    // the fast path: nothing is simulated; a rare on-chain failure costs one fee and is repaired by the caller
    microLamports = await fee();
    units = Math.min(limit, Math.ceil(knownUnits * FAST_UNITS_MARGIN) + 10_000);
  } else {
    const [f, first] = await Promise.all([fee(), hot?.blockhash() ?? io.latestBlockhash()]);
    microLamports = f;
    const sim = await io.simulate(compile(payer, first.blockhash, limit, microLamports, req));
    if (sim.err) return { kind: "failed", error: simError(sim.err, sim.logs) };
    if (ctx.dryRun) return { kind: "dryRun", logs: sim.logs, unitsConsumed: sim.unitsConsumed };
    hot?.setUnits(shape, sim.unitsConsumed);
    units = Math.min(limit, Math.ceil(sim.unitsConsumed * 1.2) + 10_000);
  }

  const { blockhash, lastValidBlockHeight } = hot?.blockhash() ?? (await io.latestBlockhash());
  const price = microLamports + (hot?.nextNonce() ?? 0);
  const tx = compile(payer, blockhash, units, price, req);
  tx.sign([signer]);
  const signature = bs58.encode(tx.signatures[0]!);
  const raw = tx.serialize();
  await ctx.onSigned?.({ signature, computeUnits: units, microLamports: price, fast: knownUnits !== null });
  const resend = async () => {
    try {
      await io.send(raw);
    } catch {
      // a send error says nothing about whether the bytes already reached a leader
    }
  };
  await resend();

  const settled = (s: TxStatus): TxOutcome | null => {
    if (s.state === "confirmed") return { kind: "confirmed", signature, slot: s.slot };
    if (s.state !== "failed") return null;
    if (knownUnits !== null) hot?.forget(shape);
    return { kind: "failed", signature, error: s.error };
  };
  // A transaction is given up only once its blockhash has expired (it can no longer land), however long
  // that takes. The timeout applies only while nothing can be read; then the outcome is flagged mayLand.
  const deadline = Date.now() + (ctx.confirmTimeoutMs ?? CONFIRM_TIMEOUT_MS);
  for (let poll = 0; ; poll++) {
    await io.sleep(FIRST_POLLS_MS[poll] ?? POLL_MS);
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
    if (poll >= FIRST_POLLS_MS.length - 1) await resend();
  }
}

/** What one `getSignatureStatuses` call takes at most. */
const STATUSES_PER_CALL = 100;

/** A signature status as the RPC returns it: null when the node knows nothing of it. */
function statusOf(s: { slot: number; err: unknown; confirmationStatus?: string | null } | null): TxStatus | null {
  if (!s) return null;
  if (s.err) return { state: "failed", error: JSON.stringify(s.err) };
  return s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized" ? { state: "confirmed", slot: s.slot } : { state: "pending" };
}

/** Many signatures' statuses, history searched: one call per 100. Null for a signature the node does not know. */
export async function signatureStatuses(conn: Pick<Connection, "getSignatureStatuses">, sigs: string[]): Promise<(TxStatus | null)[]> {
  const out: (TxStatus | null)[] = [];
  for (let i = 0; i < sigs.length; i += STATUSES_PER_CALL) {
    const chunk = sigs.slice(i, i + STATUSES_PER_CALL);
    const r = await conn.getSignatureStatuses(chunk, { searchTransactionHistory: true });
    out.push(...chunk.map((_, j) => statusOf(r.value[j] ?? null)));
  }
  return out;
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
      return statusOf(s ?? null) ?? { state: "pending" };
    },
    blockHeight: () => conn.getBlockHeight("confirmed"),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  };
}
