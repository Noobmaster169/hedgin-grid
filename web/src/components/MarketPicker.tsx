import { useMemo, useRef, useState } from "react";
import { CATEGORIES, type Category, inCategory } from "../lib/categories";
import { change24h, type MarketStats } from "../hooks/useMarketStats";
import type { Market } from "../lib/api";
import { pct, price, usd } from "../lib/format";
import { Dialog } from "./Dialog";
import { TokenLogo } from "./TokenLogo";

/** Phoenix's markets by category (All, Crypto, Equities, …), searchable, with live price and 24h change. */
/** `withGrid`: markets that have a live or halted grid, and its status, marked in the list. */
export function MarketPicker({ open, onClose, markets, stats, onPick, withGrid }: { open: boolean; onClose(): void; markets: Market[]; stats: Map<string, MarketStats>; onPick(symbol: string): void; withGrid: Map<string, string> }) {
  const [q, setQ] = useState("");
  const [cat, setCat] = useState<Category>("all");
  const [at, setAt] = useState(0);
  // the order is fixed when the picker opens (by 24h volume), so live updates don't shuffle rows under the cursor;
  // stats arrive one market at a time from the socket, so it is ranked again once every market has its numbers
  const ready = markets.length > 0 && markets.every((m) => stats.has(m.symbol));
  const statsRef = useRef(stats);
  statsRef.current = stats;
  const order = useMemo(() => {
    const ranked = [...markets].sort((a, b) => (statsRef.current.get(b.symbol)?.dayVolumeUsd ?? 0) - (statsRef.current.get(a.symbol)?.dayVolumeUsd ?? 0));
    return new Map(ranked.map((m, i) => [m.symbol, i]));
  }, [open, markets, ready]);
  const needle = q.trim().toLowerCase();
  const matches = useMemo(() => markets.filter((m) => !needle || m.symbol.toLowerCase().includes(needle) || (m.name ?? "").toLowerCase().includes(needle)), [markets, needle]);
  const list = useMemo(
    () => matches.filter((m) => inCategory(m, cat)).sort((a, b) => (order.get(a.symbol) ?? 1e9) - (order.get(b.symbol) ?? 1e9)),
    [matches, cat, order],
  );
  const choose = (s: string | undefined) => {
    if (!s) return;
    onPick(s);
    setQ("");
    onClose();
  };
  return (
    <Dialog open={open} onClose={onClose} title="Select market">
      <input
        autoFocus
        value={q}
        onChange={(e) => {
          setQ(e.target.value);
          setAt(0);
        }}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") setAt((i) => Math.min(list.length - 1, i + 1));
          if (e.key === "ArrowUp") setAt((i) => Math.max(0, i - 1));
          if (e.key === "Enter") choose(list[at]?.symbol);
        }}
        placeholder="Search markets"
        className="mb-3 w-full rounded-lg border border-border bg-background px-3 py-2 text-[13px] outline-none placeholder:text-faint focus:border-accent"
      />
      <div className="-mx-1 mb-2 flex gap-1 overflow-x-auto [scrollbar-width:none]" role="tablist" aria-label="Market category">
        {CATEGORIES.map((c) => {
          const n = matches.filter((m) => inCategory(m, c.id)).length;
          const on = cat === c.id;
          return (
            <button
              key={c.id}
              type="button"
              role="tab"
              aria-selected={on}
              onClick={() => {
                setCat(c.id);
                setAt(0);
              }}
              className={`shrink-0 rounded-md px-2.5 py-1 text-[12px] font-medium ${on ? "bg-accent-soft text-accent" : "text-muted hover:bg-secondary hover:text-foreground"}`}
            >
              {c.label} <span className={on ? "text-accent/70" : "text-faint"}>{n}</span>
            </button>
          );
        })}
      </div>
      <div className="-mx-2">
        {/* columns: market, then 24h volume (the sort key), then price with its 24h change */}
        <div className="sticky -top-4 z-10 grid grid-cols-[1fr_6.5rem_7rem] gap-3 border-b border-border bg-surface px-2 pt-2 pb-1.5 text-[11px] font-medium text-muted">
          <span>Market</span>
          <span className="text-right">24h Volume ↓</span>
          <span className="text-right">Price / 24h</span>
        </div>
        <ul role="listbox" className="pt-1">
          {list.map((m, i) => {
            const s = stats.get(m.symbol);
            const ch = change24h(s);
            return (
              <li key={m.symbol} role="option" aria-selected={i === at}>
                <button
                  type="button"
                  onMouseEnter={() => setAt(i)}
                  onClick={() => choose(m.symbol)}
                  className={`grid w-full grid-cols-[1fr_6.5rem_7rem] items-center gap-3 rounded-lg px-2 py-1.5 text-left ${i === at ? "bg-secondary" : ""}`}
                >
                  <span className="flex min-w-0 items-center gap-2.5">
                    <TokenLogo symbol={m.symbol} uri={m.logoUri} size={22} />
                    <span className="flex min-w-0 flex-col leading-tight">
                      <span className="flex items-center gap-1.5 font-medium">
                        {m.symbol}-PERP
                        {withGrid.has(m.symbol) && (
                          <span className={`rounded px-1 py-px text-[10px] font-medium ${withGrid.get(m.symbol) === "halted" || withGrid.get(m.symbol) === "failed" ? "bg-danger-soft text-danger" : "bg-up-soft text-up"}`} title={`A grid is ${withGrid.get(m.symbol)} on this market`}>
                            grid
                          </span>
                        )}
                      </span>
                      {m.name && <span className="truncate text-[11px] text-muted">{m.name}</span>}
                    </span>
                  </span>
                  <span className="num text-right text-[12px]">{usd(s?.dayVolumeUsd, { compact: true })}</span>
                  <span className="flex flex-col items-end leading-tight">
                    <span className="num text-[12px]">{price(s?.mark)}</span>
                    <span className={`num text-[11px] ${ch === null ? "text-muted" : ch >= 0 ? "text-up" : "text-down"}`}>{pct(ch)}</span>
                  </span>
                </button>
              </li>
            );
          })}
          {!list.length && <li className="px-2 py-3 text-muted">No market matches.</li>}
        </ul>
      </div>
    </Dialog>
  );
}
