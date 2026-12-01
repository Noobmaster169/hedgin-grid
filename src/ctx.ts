import { readFileSync } from "node:fs";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { type ChainIo, HotPath, type SendCtx, type TxOutcome, type TxRequest, connectionIo, sendTx } from "./chain/send.js";
import type { OrderTxRow, Store } from "./store/store.js";
import type { WriteQueue } from "./store/writeQueue.js";
import type { IxCtx } from "./vault/ix.js";
import type { PhoenixExchange } from "./phoenix/ix.js";
import { type Env, parsePrivateKey, readEnvFile } from "./env.js";
import { delegatePda, getProgram } from "./vault/program.js";
import { accessProblem, readVaultAccess } from "./vault/read.js";
import { loadPhoenixExchange } from "./phoenix/exchange.js";
import { type Config, ConfigError, loadConfig } from "./config.js";
import { Meter, type Purpose, type UsageSink } from "./meter.js";

/** How a sent transaction is metered: cancels apart from order placements. */
export const purposeOf = (label: string): Purpose => (label === "cancel" ? "cancel" : label === "close" ? "close" : "place-order");

/** Everything the service works with, built once at startup. Every Triton HTTP call goes through `meter.fetch`. */
export interface Ctx {
  config: Config;
  meter: Meter;
  conn: Connection;
  /** The vault's delegate. Held in memory only; never logged. */
  signer: Keypair;
  vault: PublicKey;
  ix(): Promise<IxCtx>;
  exchange(): Promise<PhoenixExchange>;
  /** The blockhash, fees and compute units already known, so a counter order is sent with no call first. */
  hot: HotPath;
  /**
   * Simulates, signs, sends and confirms one transaction (purpose from its label, its polls `confirm`).
   * While `maySend` is false: a `failed` outcome with no signature, and nothing is built or sent.
   * With a `tag` it is recorded as the grid's `order_tx` (see `recordedSend`); `null` only for a send made
   * before its grid has a row.
   */
  send(req: TxRequest, tag: TxTag | null): Promise<TxOutcome>;
}

/** Which grid a transaction is sent for, and what it is: `levels` are the grid levels a place carries ([] otherwise). */
export interface TxTag { gridId: number; kind: "place" | "cancel" | "close" | "open"; levels: number[] }
export type TxSettle = { status: "confirmed" | "failed" | "unknown"; slot?: number; error?: string; at: number };

/** Where sent transactions are recorded (`txLogOf`: the store's `order_tx`). */
export interface TxLog {
  /** Awaited after signing and before the first byte goes out; a rejection sends nothing. */
  sent(row: Omit<OrderTxRow, "id" | "status" | "slot" | "error" | "settledAt">): Promise<unknown>;
  /** What became of it: off every path, never waits, never throws. */
  settled(signature: string, r: TxSettle): void;
}

/** The store as the transaction log: `sent` is one insert on the send's path; a settle is a queued write. */
export function txLogOf(store: () => Pick<Store, "orderTxSent" | "orderTxSettled">, writes: Pick<WriteQueue, "push">): TxLog {
  return {
    sent: (row) => store().orderTxSent(row),
    // a settle dropped (queue backed up) or failed (database down) leaves the row `sent`: the next
    // startup's lookup (`settleOpenTxs`) finds it on chain and settles it then
    settled: (signature, r) => writes.push("a transaction's outcome", () => store().orderTxSettled(signature, r)),
  };
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** How a send's outcome is stored; null when nothing was signed (so no row was written). */
export function settleOf(out: TxOutcome, at: number): TxSettle | null {
  if (out.kind === "confirmed") return { status: "confirmed", slot: out.slot, at };
  if (out.kind !== "failed" || !out.signature) return null;
  // the same cases `placeResult` treats as "may still land"
  if (out.mayLand || /blockhash expired/.test(out.error)) return { status: "unknown", error: out.error, at };
  return { status: "failed", error: out.error, at };
}

/**
 * One send, recorded: `send` gets the hook it passes to `sendTx` as `onSigned`. The row is written as
 * `sent` after signing and before the first byte goes out; if that write fails nothing is sent and the
 * outcome is a failure with no signature (certainly not landed). Once settled, the outcome is queued as
 * a write (never waited for, never thrown). Without a tag or a log nothing is recorded.
 * `maySend` is asked again in the hook, the last moment before the bytes go out (before the row is written and
 * after it): once false, nothing is sent and the outcome is the refusal `createCtx` gives without the lock (a row
 * already written is settled failed).
 */
export async function recordedSend(send: (onSigned?: SendCtx["onSigned"]) => Promise<TxOutcome>, tag: TxTag | null, log: TxLog | null, now: () => number, maySend: () => boolean = () => true): Promise<TxOutcome> {
  const recording = tag !== null && log !== null;
  let unrecorded: unknown = null;
  let signed: string | null = null;
  let refused = false;
  const refuse = () => {
    refused = true;
    throw new Error(NOT_HOLDING_LOCK);
  };
  const onSigned: SendCtx["onSigned"] = async ({ signature, computeUnits, microLamports, fast }) => {
    if (!maySend()) refuse();
    if (!recording) return;
    try {
      await log!.sent({ gridId: tag!.gridId, kind: tag!.kind, signature, levels: tag!.levels, fast, computeUnits, microLamports, sentAt: now() });
    } catch (e) {
      unrecorded = e;
      throw e;
    }
    if (!maySend()) {
      log!.settled(signature, { status: "failed", error: NOT_HOLDING_LOCK, at: now() });
      refuse();
    }
    signed = signature;
  };
  let out: TxOutcome;
  try {
    out = await send(onSigned);
  } catch (e) {
    if (refused) return { kind: "failed", error: NOT_HOLDING_LOCK };
    if (unrecorded !== null) return { kind: "failed", error: `not sent: could not record the transaction: ${errText(unrecorded)}` };
    // recorded and maybe sent, then the send itself threw: what became of it is not known
    if (signed !== null) log!.settled(signed, { status: "unknown", error: errText(e), at: now() });
    throw e;
  }
  if (!recording) return out;
  const settle = settleOf(out, now());
  if (settle && "signature" in out && out.signature === signed) log!.settled(out.signature, settle);
  return out;
}

function loadSigner(config: Config, env: Env): Keypair {
  if (env.DELEGATE_PRIVATE_KEY) return parsePrivateKey(env.DELEGATE_PRIVATE_KEY);
  if (config.keypairPath) {
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(config.keypairPath, "utf8"));
    } catch (e) {
      throw new ConfigError(`Cannot read keypair file ${config.keypairPath}: ${(e as NodeJS.ErrnoException).code ?? "invalid JSON"}`);
    }
    if (!Array.isArray(raw) || raw.length !== 64) throw new ConfigError(`Keypair file ${config.keypairPath} is not a Solana JSON keypair`);
    return Keypair.fromSecretKey(Uint8Array.from(raw as number[]));
  }
  throw new ConfigError("No signing key: set DELEGATE_PRIVATE_KEY in .env");
}

export const NOT_HOLDING_LOCK = "not sending: this process does not hold the lock on the vault";

/**
 * The opening order's outcome as the engine takes it: `mayLand` whenever it was signed and its failure is not
 * certain (the same rule as `placeResult`), so a position that may exist is never reported as nothing bought.
 */
export function openResult(out: TxOutcome, limitTicks: number): { ok: true; signature: string; slot: number; limitTicks: number } | { ok: false; error: string; mayLand?: boolean; limitTicks: number } {
  if (out.kind === "confirmed") return { ok: true, signature: out.signature, slot: out.slot, limitTicks };
  if (out.kind !== "failed") return { ok: false, error: "simulated only (dry run): nothing was sent", limitTicks };
  if (out.error === NOT_HOLDING_LOCK) return { ok: false, error: out.error, limitTicks };
  const certain = !out.signature || (!out.mayLand && !/blockhash expired/.test(out.error));
  return { ok: false, error: out.error, ...(certain ? {} : { mayLand: true }), limitTicks };
}

/**
 * A place transaction's outcome as the engine takes it. `landed: "no"` only when it certainly did not land
 * (a failed simulation, never sent; or an error the chain itself reported), never for a send refused for
 * want of the lock: the engine's order-by-order retry would only send more of what is refused.
 */
export function placeResult(out: TxOutcome): { ok: true; signature: string; slot: number } | { ok: false; error: string; landed?: "no" } {
  if (out.kind === "confirmed") return { ok: true, signature: out.signature, slot: out.slot };
  if (out.kind !== "failed") return { ok: false, error: "dry run", landed: "no" };
  if (out.error === NOT_HOLDING_LOCK) return { ok: false, error: out.error };
  const certain = !out.signature || (!out.mayLand && !/blockhash expired/.test(out.error));
  return { ok: false, error: out.error, ...(certain ? { landed: "no" as const } : {}) };
}

/**
 * Builds everything without a network call; `usage` is where the meter writes finished minutes. `maySend`:
 * false while this process does not hold the vault's lock; `send` then sends nothing (see `Ctx.send`).
 * `txs`: where tagged sends are recorded (none: nothing is).
 */
export function createCtx(configPath: string, envPath: string, usage: UsageSink, maySend: () => boolean = () => true, txs: TxLog | null = null): Ctx {
  const env = readEnvFile(envPath, process.env);
  const config = loadConfig(configPath, env);
  const meter = new Meter({ sink: usage, pricing: config.pricing });
  // the only Connection: no websocket is ever opened (confirmations poll getSignatureStatuses)
  const conn = new Connection(config.rpcUrl, { commitment: "confirmed", fetch: meter.fetch });
  const signer = loadSigner(config, env);
  const vault = new PublicKey(config.vault);
  const base = connectionIo(conn, config.priorityFee);
  const io: ChainIo = {
    ...base,
    status: (s) => meter.withPurpose("confirm", () => base.status(s)),
    blockHeight: () => meter.withPurpose("confirm", () => base.blockHeight()),
  };
  const hot = new HotPath();
  let ix: Promise<IxCtx> | null = null;
  let exchange: Promise<PhoenixExchange> | null = null;
  return {
    config,
    meter,
    conn,
    signer,
    vault,
    hot,
    ix: () =>
      (ix ??= meter.withPurpose("startup", () => readVaultAccess(conn, vault, signer.publicKey)).then((a) => {
        // refuse to trade with a key the vault won't accept, instead of failing on the first order
        const problem = accessProblem(a, Date.now());
        if (problem) throw new ConfigError(`Cannot trade vault ${vault.toBase58()}: ${problem}`);
        return { program: getProgram(conn), vault, signer: signer.publicKey, delegate: a.signerIsAuthority ? null : delegatePda(vault, signer.publicKey) };
      })),
    exchange: () => (exchange ??= meter.withPurpose("startup", () => loadPhoenixExchange(conn))),
    // without the lock nothing is built, simulated or sent; with no signature the engine knows it did not
    // land, and its book check repairs once sending resumes
    send: async (req, tag) =>
      maySend()
        ? meter.withPurpose(purposeOf(req.label), () => recordedSend((onSigned) => sendTx({ io, signer, dryRun: false, hot, onSigned }, req), tag, txs, Date.now, maySend))
        : { kind: "failed", error: NOT_HOLDING_LOCK },
  };
}
