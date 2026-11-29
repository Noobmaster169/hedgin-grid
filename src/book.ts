import { decodeOrderbook, decodePerpAssetMap, decodeTrader } from "@ellipsis-labs/rise";
import { type Connection, PublicKey } from "@solana/web3.js";
import bs58 from "bs58";
import type { PhoenixExchange } from "./phoenix/ix.js";
import type { PerpMarket } from "./phoenix/types.js";
import { readSettledTrader } from "./phoenix/trader.js";
import type { AccountSnapshot } from "./account.js";
import type { OurOrder } from "./grid.js";
import { type RawTx, extractOrderSeqs } from "./stream.js";

const U64_MAX = (1n << 64n) - 1n;
/** Book bids store the order sequence number inverted (`!seq`), asks store it as is. */
const bidSeq = (stored: bigint) => U64_MAX - stored;
const plain = (o: { order: { isStopLoss: boolean; isConditionalOrder: boolean } }) => !o.order.isStopLoss && !o.order.isConditionalOrder;

/** One trader's resting limit orders on a decoded orderbook account (pure). */
export function ourOrders(orderbookData: Uint8Array, traderId: number): OurOrder[] {
  const ob = decodeOrderbook(orderbookData);
  const pick = (side: OurOrder["side"], list: typeof ob.bids) =>
    list.filter((o) => plain(o) && o.order.traderPositionId.traderId === traderId).map((o) => ({ side, priceTicks: Number(o.orderId.priceInTicks), remainingLots: Number(o.order.numBaseLotsRemaining) }));
  return [...pick("buy", ob.bids), ...pick("sell", ob.asks)];
}

/** The middle of best bid and best ask in ticks; null when a side is empty (pure). */
export function bookMidTicks(orderbookData: Uint8Array): number | null {
  const ob = decodeOrderbook(orderbookData);
  if (!ob.bids.length || !ob.asks.length) return null;
  const bid = ob.bids.reduce((m, o) => Math.max(m, Number(o.orderId.priceInTicks)), 0);
  const ask = ob.asks.reduce((m, o) => Math.min(m, Number(o.orderId.priceInTicks)), Number.POSITIVE_INFINITY);
  return (bid + ask) / 2;
}

/** Best bid and ask in ticks; null when a side is empty (pure). */
export function bookTopTicks(orderbookData: Uint8Array): { bidTicks: number; askTicks: number } | null {
  const ob = decodeOrderbook(orderbookData);
  if (!ob.bids.length || !ob.asks.length) return null;
  return {
    bidTicks: ob.bids.reduce((m, o) => Math.max(m, Number(o.orderId.priceInTicks)), 0),
    askTicks: ob.asks.reduce((m, o) => Math.min(m, Number(o.orderId.priceInTicks)), Number.POSITIVE_INFINITY),
  };
}

/** Top of book from one full orderbook read (used only when closing a position). */
export async function readTop(conn: Connection, orderbook: PublicKey): Promise<{ bidTicks: number; askTicks: number }> {
  const top = bookTopTicks(await readOrderbook(conn, orderbook));
  if (!top) throw new Error("the book has no bid or no ask");
  return top;
}

/** The trader id of whichever resting order carries one of `seqs`; null when none rests (pure). */
export function traderIdFromSeqs(orderbookData: Uint8Array, seqs: bigint[]): number | null {
  const want = new Set(seqs);
  const ob = decodeOrderbook(orderbookData);
  for (const o of ob.bids) if (want.has(bidSeq(o.orderId.orderSequenceNumber)) && o.order.traderPositionId.traderId != null) return o.order.traderPositionId.traderId;
  for (const o of ob.asks) if (want.has(o.orderId.orderSequenceNumber) && o.order.traderPositionId.traderId != null) return o.order.traderPositionId.traderId;
  return null;
}

async function readOrderbook(conn: Connection, orderbook: PublicKey): Promise<Buffer> {
  const info = await conn.getAccountInfo(orderbook, "confirmed");
  if (!info) throw new Error(`orderbook ${orderbook.toBase58()} not found`);
  return info.data;
}

/** Our orders, the book mid (ticks) and the slot read at, from one full read at `minContextSlot` or later. */
export async function readBook(conn: Connection, orderbook: PublicKey, traderId: number, minContextSlot = 0): Promise<{ orders: OurOrder[]; midTicks: number | null; slot: number }> {
  const { context, value } = await conn.getAccountInfoAndContext(orderbook, { commitment: "confirmed", ...(minContextSlot ? { minContextSlot } : {}) });
  if (!value) throw new Error(`orderbook ${orderbook.toBase58()} not found`);
  return { orders: ourOrders(value.data, traderId), midTicks: bookMidTicks(value.data), slot: context.slot };
}

/** Every market's settled position (assetId → signed base lots; zero ones left out), the collateral in USD and the slot read at. */
export async function readAccount(conn: Connection, trader: PublicKey, ex: PhoenixExchange, payer: PublicKey, minContextSlot = 0): Promise<AccountSnapshot> {
  const { info, slot } = await readSettledTrader(conn, trader, ex, payer, minContextSlot);
  const t = decodeTrader(info.data);
  const positions = new Map<number, number>();
  for (const e of t.positions.entries) {
    const lots = Number(e.value.baseLotPosition);
    if (lots !== 0) positions.set(Number(e.key), lots);
  }
  return { slot, collateralUsd: Number(t.state.quoteLotCollateral) / 1e6, positions };
}

/** The settled position (signed base lots) in one market, collateral in USD, and the slot it was read at. */
export async function readPosition(conn: Connection, trader: PublicKey, ex: PhoenixExchange, payer: PublicKey, assetId: number, minContextSlot = 0): Promise<{ positionLots: number; collateralUsd: number; slot: number }> {
  const { info, slot } = await readSettledTrader(conn, trader, ex, payer, minContextSlot);
  const t = decodeTrader(info.data);
  const p = t.positions.entries.find((e) => Number(e.key) === assetId);
  return { positionLots: p ? Number(p.value.baseLotPosition) : 0, collateralUsd: Number(t.state.quoteLotCollateral) / 1e6, slot };
}

/** The market's mark price in USD from the perp asset map (1.6 MB: read only at Start). */
export async function readMark(conn: Connection, ex: PhoenixExchange, market: PerpMarket): Promise<number> {
  const info = await conn.getAccountInfo(ex.perpAssetMap, "confirmed");
  if (!info) throw new Error("perp asset map not found");
  for (const { value: a } of decodePerpAssetMap(info.data).metadata.entries) {
    const p = a.staticMarketParams;
    if (Number(p.assetId) !== market.assetId || String(p.marketAccount) !== market.marketPubkey) continue;
    const ticks = BigInt(a.oraclePrice.markPrice.price.ticks);
    return (Number(ticks * BigInt(p.tickSize)) * 10 ** Number(p.baseLotDecimals)) / 1e6;
  }
  throw new Error(`no mark for ${market.symbol}`);
}

/** A confirmed transaction from the RPC as a RawTx; null while it isn't visible yet. */
export async function readRawTx(conn: Connection, signature: string): Promise<RawTx | null> {
  const tx = await conn.getTransaction(signature, { maxSupportedTransactionVersion: 0, commitment: "confirmed" });
  if (!tx?.meta) return null;
  const accountKeys = [
    ...tx.transaction.message.staticAccountKeys.map((k) => k.toBase58()),
    ...(tx.meta.loadedAddresses?.writable ?? []).map((k) => k.toBase58()),
    ...(tx.meta.loadedAddresses?.readonly ?? []).map((k) => k.toBase58()),
  ];
  const innerInstructions = (tx.meta.innerInstructions ?? []).map((g) => ({ index: g.index, instructions: g.instructions.map((ix) => ({ programIdIndex: ix.programIdIndex, accounts: ix.accounts, data: bs58.decode(ix.data) })) }));
  return { signature, slot: tx.slot, accountKeys, innerInstructions };
}

/**
 * Our trader's book id: the order sequence numbers our own placement transaction emitted, looked up
 * in the book (spec "Spike findings" b). Null when the transaction or its order can't be found.
 */
export async function resolveTraderId(conn: Connection, signature: string, ourTrader: PublicKey, orderbook: PublicKey, tries = 5, waitMs = 1_000): Promise<number | null> {
  for (let i = 0; i < tries; i++) {
    const raw = await readRawTx(conn, signature);
    if (raw) {
      const seqs = extractOrderSeqs(raw, ourTrader.toBase58());
      return seqs.length ? traderIdFromSeqs(await readOrderbook(conn, orderbook), seqs) : null;
    }
    await new Promise((r) => setTimeout(r, waitMs));
  }
  return null;
}
