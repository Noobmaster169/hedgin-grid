import { usd } from "../lib/format";
import type { GridPhase, StripChip } from "../lib/gridsView";

const PHASE: Record<GridPhase, { word: string; dot: string; text: string }> = {
  starting: { word: "starting", dot: "bg-up animate-pulse motion-reduce:animate-none", text: "text-up" },
  running: { word: "running", dot: "bg-up", text: "text-up" },
  resuming: { word: "resuming", dot: "bg-warning animate-pulse motion-reduce:animate-none", text: "text-warning" },
  halted: { word: "halted", dot: "bg-danger", text: "text-danger" },
  failed: { word: "not loaded", dot: "bg-danger", text: "text-danger" },
  stopped: { word: "stopped", dot: "bg-white/30", text: "text-muted" },
};

/** One chip per live or halted grid (halted and failed first); a chip selects its market. History opens the stopped grids. */
export function GridsStrip({ chips, selected, onSelect, onHistory }: { chips: StripChip[]; selected: string; onSelect(symbol: string): void; onHistory(): void }) {
  return (
    <nav aria-label="Grids" className="flex items-center gap-2 border-b border-border bg-surface px-4 py-1.5">
      <div className="flex min-w-0 flex-1 items-center gap-2 overflow-x-auto [scrollbar-width:none]">
        {!chips.length && <span className="py-1 text-[12px] text-muted">No grids running. Pick a market and create one.</span>}
        {chips.map((c) => {
          const p = PHASE[c.status];
          const on = c.symbol === selected;
          const tone = c.totalUsd === null ? "text-muted" : c.totalUsd > 0 ? "text-up" : c.totalUsd < 0 ? "text-down" : "";
          return (
            <button
              key={c.id}
              type="button"
              aria-pressed={on}
              onClick={() => onSelect(c.symbol)}
              title={`Grid #${c.id} on ${c.symbol}: ${p.word}`}
              className={`flex shrink-0 items-center gap-2 whitespace-nowrap rounded border px-2.5 py-1 text-[12px] ${on ? "border-accent bg-accent-soft" : "border-border hover:bg-secondary"}`}
            >
              <span className={`size-2 rounded-full ${p.dot}`} aria-hidden />
              <span className="font-medium">{c.symbol}</span>
              <span className={p.text}>{p.word}</span>
              <span className={`num ${tone}`}>{c.totalUsd === null ? "--" : `${c.totalUsd > 0 ? "+" : ""}${usd(c.totalUsd)}`}</span>
            </button>
          );
        })}
      </div>
      <button type="button" onClick={onHistory} className="shrink-0 rounded px-2 py-1 text-[12px] text-muted hover:bg-secondary hover:text-foreground">
        History ›
      </button>
    </nav>
  );
}
