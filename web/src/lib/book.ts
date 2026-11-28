/** One price level: [price USD, size in base units], as Phoenix's orderbook channel sends it. */
export type Level = [number, number];
export interface BookRow { price: number; size: number; total: number; depth: number; ours: boolean }
export interface BookView { asks: BookRow[]; bids: BookRow[]; spread: number | null; spreadPct: number | null; mid: number | null }

/**
 * The `depth` levels nearest the spread on each side, as a terminal draws them: asks highest first (the best
 * ask sits just above the spread), bids highest first. `total` runs outward from the spread; `depth` scales it
 * to the deepest total shown. `ours`: one of our orders rests at that level (pure).
 */
export function bookView(ob: { bids: Level[]; asks: Level[] }, depth: number, ourPrices: number[], tick: number): BookView {
  const near = (side: Level[], better: (a: number, b: number) => number) => [...side].sort((a, b) => better(a[0], b[0])).slice(0, depth);
  const bids = near(ob.bids, (a, b) => b - a);
  const asks = near(ob.asks, (a, b) => a - b);
  const mine = (p: number) => ourPrices.some((o) => Math.abs(o - p) < tick / 2);
  const run = (side: Level[]) => {
    let total = 0;
    return side.map(([price, size]) => ({ price, size, total: (total += size), depth: 0, ours: mine(price) }));
  };
  const b = run(bids);
  const a = run(asks);
  const deepest = Math.max(1e-12, ...b.map((r) => r.total), ...a.map((r) => r.total));
  for (const r of [...a, ...b]) r.depth = r.total / deepest;
  const best = bids[0] && asks[0] ? { bid: bids[0][0], ask: asks[0][0] } : null;
  const mid = best ? (best.bid + best.ask) / 2 : null;
  return { asks: a.reverse(), bids: b, spread: best ? best.ask - best.bid : null, spreadPct: best && mid ? (best.ask - best.bid) / mid : null, mid };
}
