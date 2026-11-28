import { type GridStateJson, lotsToBase, tickUsd } from "../lib/api";
import { amount, price, time } from "../lib/format";

/** One line along the bottom: the newest fills, the rest one click away. */
export function FillsStrip({ grid, decimals, onAll }: { grid: GridStateJson | null; decimals: number; onAll(): void }) {
  const fills = [...(grid?.fills ?? [])].sort((a, b) => b.t - a.t).slice(0, 5);
  const t = grid ? tickUsd(grid.market) : 0;
  return (
    <div className="flex items-center gap-4 overflow-hidden border-t border-border bg-surface px-4 py-2 text-[12px]">
      <span className="shrink-0 text-[11px] font-semibold uppercase tracking-[0.12em] text-muted">Fills</span>
      <div className="flex min-w-0 flex-1 items-center gap-5 overflow-hidden whitespace-nowrap">
        {!fills.length && <span className="text-faint">no fills yet</span>}
        {fills.map((f, i) => (
          <span key={`${f.t}:${i}`} className="num flex items-center gap-1.5">
            <span className="text-faint">{time(f.t)}</span>
            <span className={f.side === "buy" ? "text-up" : "text-down"}>{f.side}</span>
            <span>
              {amount(lotsToBase(f.lots, grid!.market))} @ {price(f.priceTicks * t, decimals)}
            </span>
            {f.counter && <span className="text-muted">→ {f.counter.side} @ {price(f.counter.priceTicks * t, decimals)}</span>}
          </span>
        ))}
      </div>
      <button type="button" onClick={onAll} className="shrink-0 text-muted hover:text-foreground">
        all ›
      </button>
    </div>
  );
}
