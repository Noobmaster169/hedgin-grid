import type { FillRecord, Side } from "./api.js";

/** One of the vault's fills as Phoenix indexed it (`/v1/trader/{vault}/trades-history`). `baseLotsDelta` is in base units, signed. */
export interface PhoenixFill { timestamp: string; marketSymbol: string; signature: string; baseLotsDelta: string; price: string; liquidity: "maker" | "taker"; instructionType: string; fees: string; realizedPnl: string }
/** One row of the Fills list. `source`: "phoenix" once Phoenix has indexed it (exact price and block time), else "bot". */
export interface FillRow { key: string; t: number; side: Side; price: number; size: number; note: string; source: "phoenix" | "bot"; fee: number | null }

/** A book-check fill without a window: it happened within this long before the check found it. */
const DEFAULT_WINDOW_MS = 120_000;
/** Phoenix's block time may sit a little after the bot's clock. */
const SLACK_MS = 5_000;

/** What the row says after its price: the counter order the grid placed, a close, or a partial fill (pure). */
function botNote(r: FillRecord, usd: (v: number) => string, ticksToUsd: (t: number) => number): string {
  if (r.via === "close") return "position close (market)";
  if (r.via === "open") return "grid opening (market)";
  if (!r.counter) return "partial fill";
  return `${r.counter.side} @ ${usd(ticksToUsd(r.counter.priceTicks))} placed${r.via === "book" ? " · the stream missed it" : ""}`;
}

/**
 * The market's fills: Phoenix's indexed history (exact price and block time, every fill ever, including
 * those before the bot recorded anything) joined with the bot's own records (which say what the grid did
 * about each fill). A bot record matches Phoenix's row by transaction and side; a book-check record, which
 * has no transaction, by side and size within the time it can have happened. Bot records Phoenix hasn't
 * indexed yet stay as they are. Newest first (pure).
 */
export function mergeFills(phoenix: PhoenixFill[], bot: FillRecord[], m: { tickSize: number; baseLotsDecimals: number }, usd: (v: number) => string): FillRow[] {
  const ticksToUsd = (t: number) => (t * m.tickSize) / 10 ** (6 - m.baseLotsDecimals);
  const base = 10 ** m.baseLotsDecimals;
  const counts = new Map<string, number>();
  const rows = phoenix.map((p) => {
    const delta = Number(p.baseLotsDelta);
    const side: Side = delta > 0 ? "buy" : "sell";
    const k = `${p.signature}:${side}`;
    const n = counts.get(k) ?? 0;
    counts.set(k, n + 1);
    const row: FillRow = { key: `${k}:${n}`, t: Date.parse(p.timestamp), side, price: Number(p.price), size: Math.abs(delta), note: p.liquidity === "taker" ? "market order" : "limit order filled", source: "phoenix", fee: Number(p.fees) };
    return { row, sig: p.signature, matched: false };
  });
  const out: FillRow[] = [];
  bot.forEach((r, i) => {
    const size = r.lots / base;
    const price = ticksToUsd(r.priceTicks);
    const fits = (c: (typeof rows)[number]) => {
      if (c.matched || c.row.side !== r.side) return false;
      if (r.sig) return c.sig === r.sig;
      const from = r.since ?? r.t - DEFAULT_WINDOW_MS;
      return Math.abs(c.row.size - size) < 1e-9 && c.row.t >= from - SLACK_MS && c.row.t <= r.t + SLACK_MS;
    };
    const match = rows.filter(fits).sort((a, b) => Math.abs(a.row.price - price) - Math.abs(b.row.price - price))[0];
    const note = botNote(r, usd, ticksToUsd);
    if (match) {
      match.matched = true;
      match.row = { ...match.row, note };
    } else out.push({ key: `${r.sig ?? "book"}:${r.side}:bot${i}`, t: r.t, side: r.side, price, size, note, source: "bot", fee: null });
  });
  return [...rows.map((c) => c.row), ...out].sort((a, b) => b.t - a.t);
}
