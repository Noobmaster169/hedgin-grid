import bs58 from "bs58";
import Client, { CommitmentLevel, SubscribeUpdate, type SubscribeUpdateTransaction } from "@triton-one/yellowstone-grpc";
import { PHOENIX_LOG_AUTHORITY, PHOENIX_PROGRAM_ID } from "./copied/venues/phoenix/accounts.js";
import type { Fill } from "./grid.js";
import type { Meter } from "./meter.js";

/**
 * A confirmed transaction reduced to what Phoenix's events need. Both the RPC (`getTransaction`) and the
 * Dragon's Mouth stream are mapped to it. `accountKeys` = static keys, then loaded writable, then loaded readonly.
 */
export interface RawTx {
  signature: string;
  slot: number;
  accountKeys: string[];
  innerInstructions: { index: number; instructions: { programIdIndex: number; accounts: number[] | Uint8Array; data: Uint8Array }[] }[];
}
export type StreamFill = Fill & { slot: number; positionAfterLots: number };

// Phoenix's self-CPI event pair, proven in the spike (spec "Spike findings")
const HEADER_DISC = Buffer.from("f70786cbb5479947", "hex");
const BODY_DISC = Buffer.from("8de6d6f209d1cfaa", "hex");
const TAG_FILL = 5;
const TAG_ORDER = 44;
const FILL_LEN = 78; // the fields read below end at offset 78
const PHOENIX = PHOENIX_PROGRAM_ID.toBase58();
const LOG_AUTHORITY = PHOENIX_LOG_AUTHORITY.toBase58();

/** Every Phoenix event in the transaction, in order; malformed pairs are skipped. */
export function phoenixEvents(tx: RawTx): Buffer[] {
  const out: Buffer[] = [];
  let lengths: number[] | null = null;
  for (const group of tx?.innerInstructions ?? []) {
    for (const ix of group.instructions ?? []) {
      const accounts = Array.from(ix.accounts ?? []);
      if (tx.accountKeys[ix.programIdIndex] !== PHOENIX || accounts.length !== 1 || tx.accountKeys[accounts[0]!] !== LOG_AUTHORITY) continue;
      const d = Buffer.from(ix.data);
      if (d.length < 16) continue;
      const n = d.readUInt32LE(12);
      if (d.subarray(0, 8).equals(HEADER_DISC)) {
        lengths = d.length >= 16 + 2 * n ? Array.from({ length: n }, (_, i) => d.readUInt16LE(16 + 2 * i)) : null;
      } else if (d.subarray(0, 8).equals(BODY_DISC) && lengths && lengths.length === n) {
        let off = 16;
        for (const len of lengths) {
          if (off + len > d.length) break;
          out.push(d.subarray(off, off + len));
          off += len;
        }
        lengths = null;
      }
    }
  }
  return out;
}

/** Fills where `ourTrader` was the maker. `side` is our side: the maker's bid filled = we bought. */
export function extractOurFills(tx: RawTx, ourTrader: string): StreamFill[] {
  const fills: StreamFill[] = [];
  let events: Buffer[];
  try {
    events = phoenixEvents(tx);
  } catch {
    return [];
  }
  events.forEach((e, i) => {
    if (e[0] !== TAG_FILL || e.length < FILL_LEN) return;
    if (bs58.encode(e.subarray(34, 66)) !== ourTrader) return;
    fills.push({
      seq: `${tx.signature}:${i}`,
      side: e[9] === 0 ? "buy" : "sell",
      priceTicks: Number(e.readBigUInt64LE(10)),
      lots: Number(e.readBigUInt64LE(18)),
      slot: tx.slot,
      positionAfterLots: Number(e.readBigInt64LE(70)),
    });
  });
  return fills;
}

/** Order sequence numbers `trader` placed in this transaction (order-packet events: trader + seq end the event). */
export function extractOrderSeqs(tx: RawTx, trader: string): bigint[] {
  return phoenixEvents(tx)
    .filter((e) => e[0] === TAG_ORDER && e.length >= 41 && bs58.encode(e.subarray(e.length - 40, e.length - 8)) === trader)
    .map((e) => e.readBigUInt64LE(e.length - 8));
}

/** A Dragon's Mouth transaction update as a RawTx; null when it carries no transaction. */
export function fromYellowstone(u: SubscribeUpdateTransaction): RawTx | null {
  const t = u.transaction;
  if (!t?.transaction?.message || !t.meta) return null;
  const keys = [...t.transaction.message.accountKeys, ...t.meta.loadedWritableAddresses, ...t.meta.loadedReadonlyAddresses].map((k) => bs58.encode(k));
  return {
    signature: bs58.encode(t.signature),
    slot: Number(u.slot),
    accountKeys: keys,
    innerInstructions: t.meta.innerInstructions.map((g) => ({ index: g.index, instructions: g.instructions.map((ix) => ({ programIdIndex: ix.programIdIndex, accounts: ix.accounts, data: ix.data })) })),
  };
}

export interface FillStream { close(): void }
interface Teardown { cancel?(): void; destroy?(): void; end(): void }
/** Ends a subscription for sure: cancel the call where the client supports it, else destroy, else half-close. */
const teardown = (s: Teardown) => (s.cancel ? s.cancel() : s.destroy ? s.destroy() : s.end());

const PING_MS = 30_000;
const MAX_BACKOFF_MS = 30_000;

/**
 * Streams every confirmed, successful transaction touching the orderbook and hands our fills to
 * `onFill`. Reconnects forever with backoff; `onReconnect` fires after each resubscribe so the
 * caller can run a book check for anything missed while down. Every update is metered.
 */
export function startFillStream(opts: {
  url: string;
  token: string;
  orderbook: string;
  ourTrader: string;
  meter: Meter;
  onFill: (f: StreamFill) => void;
  onReconnect: () => void;
  log: (msg: string) => void;
  /** Tests only: replaces the Yellowstone client. */
  clientFactory?: () => Pick<InstanceType<typeof Client.default>, "connect" | "subscribe">;
}): FillStream {
  let closed = false;
  let current: Teardown | null = null;
  let ping: NodeJS.Timeout | null = null;
  const request = {
    accounts: {},
    slots: {},
    transactions: { grid: { vote: false, failed: false, accountInclude: [opts.orderbook], accountExclude: [], accountRequired: [] } },
    transactionsStatus: {},
    blocks: {},
    blocksMeta: {},
    entry: {},
    accountsDataSlice: [],
    commitment: CommitmentLevel.CONFIRMED,
  };

  const run = async () => {
    let backoff = 1_000;
    let first = true;
    while (!closed) {
      try {
        // typed as the module under nodenext, but the default import is the class itself at runtime
        const ClientCtor = ((Client as unknown as { default?: unknown }).default ?? Client) as typeof Client.default;
        const client = opts.clientFactory?.() ?? new ClientCtor(opts.url, opts.token, undefined);
        await client.connect();
        const stream = await client.subscribe(request as never);
        if (closed) {
          // close() ran while we were connecting: nothing else will end this subscription
          teardown(stream as unknown as Teardown);
          break;
        }
        current = stream as unknown as Teardown;
        await new Promise<void>((resolve, reject) => {
          ping = setInterval(() => stream.write({ ...request, ping: { id: 1 } }, () => undefined), PING_MS);
          if (!first) {
            opts.meter.record("grpc:reconnects", 1, 0, "stream");
            opts.onReconnect();
          }
          first = false;
          backoff = 1_000;
          opts.log("fill stream connected");
          stream.on("data", (u: SubscribeUpdate) => {
            const bytes = SubscribeUpdate.encode(u).finish().length;
            if (u.transaction) {
              opts.meter.record("grpc:transactions", 1, bytes, "stream");
              const raw = fromYellowstone(u.transaction);
              if (raw) for (const f of extractOurFills(raw, opts.ourTrader)) opts.onFill(f);
            } else opts.meter.record(u.ping || u.pong ? "grpc:ping" : "grpc:other", 1, bytes, "stream");
          });
          stream.on("error", reject);
          stream.on("end", resolve);
          stream.on("close", resolve);
        });
      } catch (e) {
        if (!closed) opts.log(`fill stream error: ${e instanceof Error ? e.message : String(e)}`);
      } finally {
        if (ping) clearInterval(ping);
        current = null;
      }
      if (closed) break;
      first = false;
      await new Promise((r) => setTimeout(r, backoff));
      backoff = Math.min(MAX_BACKOFF_MS, backoff * 2);
    }
  };
  void run();
  return {
    close() {
      closed = true;
      if (current) teardown(current);
    },
  };
}
