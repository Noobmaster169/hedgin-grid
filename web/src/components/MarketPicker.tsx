import { useMemo, useState } from "react";
import { change24h, type MarketStats } from "../hooks/useMarketStats";
import type { Market } from "../lib/api";
import { pct, price } from "../lib/format";
import { Dialog } from "./Dialog";
import { TokenLogo } from "./TokenLogo";

/** Searchable list of Phoenix markets with live price and 24h change. */
export function MarketPicker({ open, onClose, markets, stats, onPick }: { open: boolean; onClose(): void; markets: Market[]; stats: Map<string, MarketStats>; onPick(symbol: string): void }) {
  const [q, setQ] = useState("");
  const [at, setAt] = useState(0);
  const list = useMemo(
    () =>
      markets
        .filter((m) => m.symbol.toLowerCase().includes(q.trim().toLowerCase()))
        .sort((a, b) => (stats.get(b.symbol)?.dayVolumeUsd ?? 0) - (stats.get(a.symbol)?.dayVolumeUsd ?? 0)),
    [markets, stats, q],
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
      <ul className="-mx-2" role="listbox">
        {list.map((m, i) => {
          const s = stats.get(m.symbol);
          const ch = change24h(s);
          return (
            <li key={m.symbol} role="option" aria-selected={i === at}>
              <button
                type="button"
                onMouseEnter={() => setAt(i)}
                onClick={() => choose(m.symbol)}
                className={`grid w-full grid-cols-[1fr_auto_4.5rem] items-center gap-3 rounded-lg px-2 py-1.5 text-left ${i === at ? "bg-secondary" : ""}`}
              >
                <span className="flex min-w-0 items-center gap-2.5">
                  <TokenLogo symbol={m.symbol} uri={m.logoUri} size={22} />
                  <span className="flex min-w-0 flex-col leading-tight">
                    <span className="font-medium">{m.symbol}-PERP</span>
                    {m.name && <span className="truncate text-[11px] text-muted">{m.name}</span>}
                  </span>
                </span>
                <span className="num text-[12px]">{price(s?.mark)}</span>
                <span className={`num text-right text-[12px] ${ch === null ? "text-muted" : ch >= 0 ? "text-up" : "text-down"}`}>{pct(ch)}</span>
              </button>
            </li>
          );
        })}
        {!list.length && <li className="px-2 py-3 text-muted">No market matches.</li>}
      </ul>
    </Dialog>
  );
}
