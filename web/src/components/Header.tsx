import { change24h, type MarketStats } from "../hooks/useMarketStats";
import type { GridStateJson } from "../lib/api";
import { pct, price, usd } from "../lib/format";

const STATUS = {
  idle: { label: "idle", dot: "bg-white/30", text: "text-muted" },
  running: { label: "running", dot: "bg-up", text: "text-up" },
  halted: { label: "halted", dot: "bg-danger", text: "text-danger" },
} as const;

/** Slim top bar: market, live price stats, grid status, RPC cost. */
export function Header({ symbol, stats, decimals, grid, rpcProjected, onPickMarket, onHalt, onRpc }: {
  symbol: string;
  stats: MarketStats | undefined;
  decimals: number;
  grid: GridStateJson | null;
  rpcProjected: number | null;
  onPickMarket(): void;
  onHalt(): void;
  onRpc(): void;
}) {
  const status = grid?.status === "running" ? STATUS.running : grid?.status === "halted" ? STATUS.halted : STATUS.idle;
  const ch = change24h(stats);
  const locked = grid?.status === "running";
  return (
    <header className="flex flex-wrap items-center gap-x-6 gap-y-1 border-b border-border bg-surface px-4 py-2">
      <span className="text-[13px] font-semibold tracking-tight text-foreground/90">perps-grid</span>
      <button
        type="button"
        onClick={onPickMarket}
        disabled={locked}
        title={locked ? "The market is fixed while a grid runs" : "Change market"}
        className="flex items-center gap-1.5 rounded-lg bg-secondary px-2.5 py-1 font-semibold hover:bg-secondary-hover disabled:cursor-default disabled:hover:bg-secondary"
      >
        {symbol}-PERP {!locked && <span className="text-muted">▾</span>}
      </button>
      <span className="num text-[15px] font-medium">{price(stats?.mark, decimals)}</span>
      <Stat label="24h" value={pct(ch)} tone={ch === null ? "" : ch >= 0 ? "text-up" : "text-down"} />
      <Stat label="funding 1h" value={stats ? `${stats.fundingRate.toFixed(4)}%` : "--"} tone={stats ? (stats.fundingRate >= 0 ? "text-up" : "text-down") : ""} />
      <Stat label="24h vol" value={usd(stats?.dayVolumeUsd, { compact: true })} />
      <div className="ml-auto flex items-center gap-4">
        <button type="button" onClick={grid?.status === "halted" ? onHalt : undefined} className={`flex items-center gap-2 text-[12px] ${status.text} ${grid?.status === "halted" ? "cursor-pointer" : "cursor-default"}`}>
          <span className={`size-2 rounded-full ${status.dot} ${grid?.status === "running" ? "animate-pulse" : ""}`} />
          {status.label}
        </button>
        <button type="button" onClick={onRpc} className="rounded-lg px-2 py-1 text-[12px] text-muted hover:bg-secondary hover:text-foreground" title="RPC usage">
          RPC <span className="num text-foreground">{rpcProjected === null ? "--" : usd(rpcProjected)}</span>/mo
        </button>
      </div>
    </header>
  );
}

function Stat({ label, value, tone = "" }: { label: string; value: string; tone?: string }) {
  return (
    <span className="hidden items-baseline gap-1.5 text-[12px] sm:flex">
      <span className="text-muted">{label}</span>
      <span className={`num ${tone}`}>{value}</span>
    </span>
  );
}
