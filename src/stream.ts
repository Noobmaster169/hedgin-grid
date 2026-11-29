import bs58 from "bs58";
import Client, { CommitmentLevel, SubscribeUpdate, type SubscribeUpdateTransaction } from "@triton-one/yellowstone-grpc";
import { PHOENIX_LOG_AUTHORITY, PHOENIX_PROGRAM_ID } from "./phoenix/accounts.js";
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
const TAG_ORDER = 44;
/**
 * Maker fills come in two layouts. Tag 5 (the spike's) and tag 3, which every fill of the vault's trader has
 * used so far, cranks and plain takes alike. Tag 3 adds a u64 quote amount at 26, moving the maker and its
 * position 8 bytes later. Side (9), price in ticks (10) and base lots (18) sit at the same offsets in both.
 */
const MAKER_FILL: Record<number, { trader: number; positionAfter: number }> = { 5: { trader: 34, positionAfter: 70 }, 3: { trader: 42, positionAfter: 78 } };
/** Tag 6: one taker order's fill summary. Checked on 7 of the vault's market orders against Phoenix's API. */
const TAG_TAKER = 6;
const TAKER = { trader: 1, side: 49, lots: 50, quote: 58, fee: 66, positionAfter: 74, end: 82 };
/** Quote lots are micro-USD. */
const QUOTE_LOTS_PER_USD = 1e6;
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
    const at = MAKER_FILL[e[0]!];
    if (!at || e.length < at.positionAfter + 8) return;
    if (bs58.encode(e.subarray(at.trader, at.trader + 32)) !== ourTrader) return;
    fills.push({
      seq: `${tx.signature}:${i}`,
      side: e[9] === 0 ? "buy" : "sell",
      priceTicks: Number(e.readBigUInt64LE(10)),
      lots: Number(e.readBigUInt64LE(18)),
      slot: tx.slot,
      positionAfterLots: Number(e.readBigInt64LE(at.positionAfter)),
    });
  });
  return fills;
}

/** One market trade: a transaction's maker fills for one taker side, summed (`priceTicks` = their average). */
export interface MarketTrade { signature: string; slot: number; takerSide: "buy" | "sell"; lots: number; priceTicks: number; ours: boolean }

/** Every trade in the transaction, any trader's; `ours` when we were the maker or the taker (pure). */
export function extractMarketTrades(tx: RawTx, ourTrader: string): MarketTrade[] {
  let events: Buffer[];
  try {
    events = phoenixEvents(tx);
  } catch {
    return [];
  }
  const groups = new Map<"buy" | "sell", { lots: number; notional: number; ours: boolean }>();
  const ourTakes = new Set<"buy" | "sell">();
  for (const e of events) {
    const at = MAKER_FILL[e[0]!];
    if (at && e.length >= at.positionAfter + 8) {
      // the maker's bid filled = the taker sold
      const takerSide = e[9] === 0 ? "sell" : "buy";
      const lots = Number(e.readBigUInt64LE(18));
      const g = groups.get(takerSide) ?? { lots: 0, notional: 0, ours: false };
      g.lots += lots;
      g.notional += lots * Number(e.readBigUInt64LE(10));
      g.ours ||= bs58.encode(e.subarray(at.trader, at.trader + 32)) === ourTrader;
      groups.set(takerSide, g);
    } else if (e[0] === TAG_TAKER && e.length >= TAKER.end && bs58.encode(e.subarray(TAKER.trader, TAKER.trader + 32)) === ourTrader) {
      ourTakes.add(e[TAKER.side] === 0 ? "buy" : "sell");
    }
  }
  for (const side of ourTakes) if (groups.has(side)) groups.get(side)!.ours = true;
  return [...groups].filter(([, g]) => g.lots > 0).map(([takerSide, g]) => ({ signature: tx.signature, slot: tx.slot, takerSide, lots: g.lots, priceTicks: Math.round((g.notional / g.lots) * 1e6) / 1e6, ours: g.ours }));
}

/** Our market order's fill: `quoteUsd` is what it traded for in total, so the average price is quoteUsd ÷ base. */
export interface TakerFill { seq: string; side: "buy" | "sell"; lots: number; quoteUsd: number; feeUsd: number; slot: number; positionAfterLots: number }

/** Fills where `ourTrader` was the taker (our own market orders, e.g. a close). */
export function extractOurTakerFills(tx: RawTx, ourTrader: string): TakerFill[] {
  let events: Buffer[];
  try {
    events = phoenixEvents(tx);
  } catch {
    return [];
  }
  const out: TakerFill[] = [];
  events.forEach((e, i) => {
    if (e[0] !== TAG_TAKER || e.length < TAKER.end) return;
    if (bs58.encode(e.subarray(TAKER.trader, TAKER.trader + 32)) !== ourTrader) return;
    out.push({
      seq: `${tx.signature}:${i}`,
      side: e[TAKER.side] === 0 ? "buy" : "sell",
      lots: Number(e.readBigUInt64LE(TAKER.lots)),
      quoteUsd: Number(e.readBigUInt64LE(TAKER.quote)) / QUOTE_LOTS_PER_USD,
      feeUsd: Number(e.readBigUInt64LE(TAKER.fee)) / QUOTE_LOTS_PER_USD,
      slot: tx.slot,
      positionAfterLots: Number(e.readBigInt64LE(TAKER.positionAfter)),
    });
  });
  return out;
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
export type StreamStatus = "connecting" | "live" | "offline";
interface Teardown { cancel?(): void; destroy?(): void; end(): void }
/** Ends a subscription for sure: cancel the call where the client supports it, else destroy, else half-close. */
const teardown = (s: Teardown) => (s.cancel ? s.cancel() : s.destroy ? s.destroy() : s.end());

const PING_MS = 30_000;
const MAX_BACKOFF_MS = 30_000;

/**
 * Streams every confirmed, successful transaction touching the orderbook and hands our fills to
 * `onFill`. Reconnects forever with backoff; `onConnect` fires after every subscribe, the first one
 * included, so the caller can run a book check for anything that filled while the stream wasn't up
 * (an outage, or the start of a grid before its trader id was known). Every update is metered.
 */
export function startFillStream(opts: {
  url: string;
  token: string;
  orderbook: string;
  ourTrader: string;
  /** Every update is counted (`record` only). */
  meter: Pick<Meter, "record">;
  onFill: (f: StreamFill) => void;
  /** Every trade on the market (any trader), one call per transaction that has any. */
  onTrades?: (t: MarketTrade[]) => void;
  /** "connecting" before each (re)subscribe, "live" once subscribed, "offline" while waiting to retry. */
  onStatus?: (s: StreamStatus) => void;
  /** Each confirmed block's time (ms), so trades show when they landed rather than when they arrived. */
  onBlockTime?: (slot: number, ms: number) => void;
  /** Each confirmed block's hash and height: a fresh blockhash for our own transactions, with no RPC call. */
  onBlock?: (blockhash: string, blockHeight: number) => void;
  onConnect: () => void;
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
    // every block's meta (~2.5 small updates a second) carries its block time
    blocksMeta: opts.onBlockTime || opts.onBlock ? { time: {} } : {},
    entry: {},
    accountsDataSlice: [],
    commitment: CommitmentLevel.CONFIRMED,
  };

  const run = async () => {
    let backoff = 1_000;
    let first = true;
    while (!closed) {
      opts.onStatus?.("connecting");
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
          if (!first) opts.meter.record("grpc:reconnects", 1, 0, "stream");
          opts.onConnect();
          first = false;
          backoff = 1_000;
          opts.log("fill stream connected");
          opts.onStatus?.("live");
          stream.on("data", (u: SubscribeUpdate) => {
            const bytes = SubscribeUpdate.encode(u).finish().length;
            if (u.transaction) {
              opts.meter.record("grpc:transactions", 1, bytes, "stream");
              const raw = fromYellowstone(u.transaction);
              if (raw) {
                for (const f of extractOurFills(raw, opts.ourTrader)) opts.onFill(f);
                const trades = extractMarketTrades(raw, opts.ourTrader);
                if (trades.length) opts.onTrades?.(trades);
              }
            } else if (u.blockMeta) {
              opts.meter.record("grpc:blocksMeta", 1, bytes, "stream");
              const ts = u.blockMeta.blockTime?.timestamp;
              if (ts) opts.onBlockTime?.(Number(u.blockMeta.slot), Number(ts) * 1000);
              const height = u.blockMeta.blockHeight?.blockHeight;
              if (u.blockMeta.blockhash && height !== undefined) opts.onBlock?.(u.blockMeta.blockhash, Number(height));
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
      opts.onStatus?.("offline");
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
