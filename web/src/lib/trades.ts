import type { LiveTrade } from "./api.js";

/** A market trade as Phoenix's REST and websocket send it (`baseQty` < 0: the taker sold). */
export interface PhoenixTrade { marketSymbol: string; baseQty: string; quoteQty: string; price: string; timestamp: string | number; transactionSignature: string; instructionType: string }
/** One row of the trades list: a transaction's trades for one taker side; `t` = its block time (ms). */
export interface TradeRow { key: string; signature: string; t: number; takerSide: "buy" | "sell"; size: number; price: number; ours: boolean }

const ms = (ts: string | number) => (typeof ts === "number" ? (ts < 1e12 ? ts * 1000 : ts) : Date.parse(ts));

export function fromPhoenix(r: PhoenixTrade): TradeRow {
  const qty = Number(r.baseQty);
  const takerSide = qty < 0 ? "sell" : "buy";
  return { key: `${r.transactionSignature}:${takerSide}`, signature: r.transactionSignature, t: ms(r.timestamp), takerSide, size: Math.abs(qty), price: Number(r.price), ours: false };
}

/**
 * Phoenix sends one row per maker fill, so a taker that took several resting orders arrives as several rows
 * with the same transaction and side. The bot sums them into one; so does this (size added, price averaged
 * by size), keeping the order rows first appeared in (pure).
 */
export function combineFills(rows: TradeRow[]): TradeRow[] {
  const by = new Map<string, TradeRow>();
  for (const r of rows) {
    const c = by.get(r.key);
    if (!c) by.set(r.key, { ...r });
    else {
      const size = c.size + r.size;
      by.set(r.key, { ...c, price: (c.price * c.size + r.price * r.size) / size, size, ours: c.ours || r.ours });
    }
  }
  return [...by.values()];
}

/**
 * A trade the bot's own fill stream decoded (lots and ticks → base and USD), timed by its block. Its arrival
 * time stands in only for the moment before the block's time reaches the bot.
 */
export function fromBot(t: LiveTrade, m: { tickSize: number; baseLotsDecimals: number }): TradeRow {
  return { key: `${t.signature}:${t.takerSide}`, signature: t.signature, t: t.blockTime ?? t.t, takerSide: t.takerSide, size: t.lots / 10 ** m.baseLotsDecimals, price: t.priceTicks * (m.tickSize / 10 ** (6 - m.baseLotsDecimals)), ours: t.ours };
}

/**
 * Phoenix's trades plus the bot's stream (which often sees a trade first): one row per transaction and taker
 * side, Phoenix's numbers where both have it, flagged ours when the bot says so; newest first.
 */
export function mergeTrades(phoenix: TradeRow[], bot: TradeRow[], limit: number): TradeRow[] {
  const ours = new Set(bot.filter((t) => t.ours).map((t) => t.key));
  const rows = new Map<string, TradeRow>();
  for (const t of bot) rows.set(t.key, t);
  for (const t of phoenix) rows.set(t.key, { ...t, ours: t.ours || ours.has(t.key) });
  return [...rows.values()].sort((a, b) => b.t - a.t).slice(0, limit);
}
