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
  const tone = ch === null ? "" : ch >= 0 ? "text-up" : "text-down";
  return (
    <header className="flex flex-wrap items-center gap-x-8 gap-y-2 border-b border-border bg-surface px-4 py-2.5">
      <button
        type="button"
        onClick={onPickMarket}
        disabled={locked}
        title={locked ? "The market is fixed while a grid runs" : "Change market"}
        className="flex items-center gap-2 text-[20px] font-semibold tracking-tight disabled:cursor-default"
      >
        {symbol}USD
        <span className="rounded bg-secondary px-1.5 py-0.5 text-[11px] font-medium text-muted">Perp</span>
        {!locked && <span className="text-[12px] text-muted">▾</span>}
      </button>
      <div className="flex flex-col leading-tight">
        <span className={`num text-[20px] font-semibold ${tone}`}>{stats ? stats.mark.toFixed(decimals) : "--"}</span>
        <span className={`num text-[12px] ${tone}`}>{stats && ch !== null ? `${(stats.mark - stats.prevDayMark).toFixed(decimals)} ${pct(ch)}` : "--"}</span>
      </div>
      <Stat label="24h Open" value={price(stats?.prevDayMark, decimals)} />
      <Stat label="Funding (1h)" value={stats ? `${stats.fundingRate.toFixed(4)}%` : "--"} tone={stats ? (stats.fundingRate >= 0 ? "text-up" : "text-down") : ""} />
      <Stat label="24h Vol (USD)" value={usd(stats?.dayVolumeUsd, { compact: true })} />
      <div className="ml-auto flex items-center gap-4">
        <button type="button" onClick={grid?.status === "halted" ? onHalt : undefined} className={`flex items-center gap-2 text-[12px] ${status.text} ${grid?.status === "halted" ? "cursor-pointer" : "cursor-default"}`}>
          <span className={`size-2 rounded-full ${status.dot} ${grid?.status === "running" ? "animate-pulse" : ""}`} />
          Grid {status.label}
        </button>
        <button type="button" onClick={onRpc} className="flex flex-col items-end rounded px-2 py-0.5 leading-tight hover:bg-secondary" title="RPC usage">
          <span className="text-[11px] text-muted">RPC cost</span>
          <span className="num text-[12px]">{rpcProjected === null ? "--" : usd(rpcProjected)}/mo</span>
        </button>
      </div>
    </header>
  );
}

function Stat({ label, value, tone = "" }: { label: string; value: string; tone?: string }) {
  return (
    <div className="hidden flex-col leading-tight md:flex">
      <span className="text-[11px] text-muted">{label}</span>
      <span className={`num mt-0.5 text-[12px] ${tone}`}>{value}</span>
    </div>
  );
}
