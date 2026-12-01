import { type ReactNode, useEffect, useMemo, useState } from "react";
import { useSocketStatus } from "../hooks/useCandles";
import { useMarketTrades, useOrderbook } from "../hooks/useMarketFeed";
import { type LiveState, type Market, tickUsd } from "../lib/api";
import { type BookRow, bookView } from "../lib/book";
import { age, amount, pct, price, time } from "../lib/format";
import { fromBot, mergeTrades } from "../lib/trades";

type Tab = "book" | "trades";
const DEPTH = 14;
const TRADES_SHOWN = 40;

/**
 * Order book and market trades, streamed from Phoenix's public websocket (no RPC). Levels where the grid's
 * orders rest are marked; on the grid's market, the bot's own fill stream adds trades the moment they land
 * and flags ours.
 */
export function MarketPanel({ symbol, market, decimals, ourPrices, live, onCollapse }: { symbol: string; market: Market | undefined; decimals: number; ourPrices: number[]; live: LiveState | undefined; onCollapse?: () => void }) {
  const [tab, setTab] = useState<Tab>("book");
  const socket = useSocketStatus();
  return (
    <section className="flex h-full min-h-0 flex-col bg-surface" aria-label="Order book and trades">
      <div className="flex items-center gap-5 border-b border-border px-3" role="tablist">
        <TabBtn on={tab === "book"} onClick={() => setTab("book")}>
          Order book
        </TabBtn>
        <TabBtn on={tab === "trades"} onClick={() => setTab("trades")}>
          Trades
        </TabBtn>
        <span className="ml-auto flex items-center gap-1.5 text-[11px] text-muted" title="Phoenix's market-data websocket">
          <span className={`size-1.5 rounded-full ${socket === "live" ? "bg-up" : socket === "connecting" ? "bg-warning" : "bg-danger"}`} aria-hidden />
          {socket === "live" ? "Live" : socket === "connecting" ? "Connecting" : "Reconnecting"}
        </span>
        {onCollapse && (
          <button type="button" onClick={onCollapse} className="-mr-1 rounded p-1 text-muted hover:bg-raised hover:text-foreground" aria-label="Hide the order book panel" title="Hide the order book (widens the chart)">
            <Chevron dir="right" />
          </button>
        )}
      </div>
      <div className="min-h-0 flex-1" role="tabpanel">
        {tab === "book" ? <Book symbol={symbol} market={market} decimals={decimals} ourPrices={ourPrices} /> : <Trades symbol={symbol} market={market} decimals={decimals} live={live} />}
      </div>
    </section>
  );
}

function Book({ symbol, market, decimals, ourPrices }: { symbol: string; market: Market | undefined; decimals: number; ourPrices: number[] }) {
  const { book, error } = useOrderbook(symbol);
  const tick = market ? tickUsd(market) : 0.01;
  const v = useMemo(() => (book ? bookView(book, DEPTH, ourPrices, tick) : null), [book, ourPrices, tick]);
  if (!v) return error ? <Notice tone="danger">Order book unavailable: {error}. Retrying every 5 s.</Notice> : <Skeleton rows={DEPTH * 2} />;
  return (
    <div className="num flex h-full flex-col text-[12px]">
      <Head cols={["Price (USD)", `Size (${symbol})`, "Total"]} />
      <div className="flex min-h-0 flex-1 flex-col justify-end overflow-hidden">{v.asks.length ? v.asks.map((r) => <BookLine key={`a${r.price}`} r={r} side="ask" decimals={decimals} />) : <Notice>No asks</Notice>}</div>
      <div className="flex items-baseline gap-3 border-y border-border px-3 py-1.5">
        <span className="text-[14px] font-semibold">{price(v.mid, decimals)}</span>
        <span className="text-[11px] text-muted" title="Best ask minus best bid">
          Spread {v.spread === null ? "--" : `${price(v.spread, decimals)} (${pct(v.spreadPct, { signed: false })})`}
        </span>
      </div>
      <div className="min-h-0 flex-1 overflow-hidden">{v.bids.length ? v.bids.map((r) => <BookLine key={`b${r.price}`} r={r} side="bid" decimals={decimals} />) : <Notice>No bids</Notice>}</div>
    </div>
  );
}

function BookLine({ r, side, decimals }: { r: BookRow; side: "bid" | "ask"; decimals: number }) {
  return (
    <div className="relative grid h-5 shrink-0 grid-cols-3 items-center px-3" title={r.ours ? "One of your grid's orders rests here" : undefined}>
      <span className={`absolute inset-y-0 right-0 ${side === "bid" ? "bg-up-soft" : "bg-danger-soft"}`} style={{ width: `${Math.round(r.depth * 100)}%` }} aria-hidden />
      <span className={`relative flex items-center gap-1 ${side === "bid" ? "text-up" : "text-down"}`}>
        {r.ours && <span className="size-1.5 rounded-full bg-accent" aria-label="your order" />}
        {price(r.price, decimals).slice(1)}
      </span>
      <span className="relative text-right">{amount(r.size, r.price)}</span>
      <span className="relative text-right text-muted">{amount(r.total, r.price)}</span>
    </div>
  );
}

function Trades({ symbol, market, decimals, live }: { symbol: string; market: Market | undefined; decimals: number; live: LiveState | undefined }) {
  const { trades, loading, error } = useMarketTrades(symbol);
  const fromStream = market && live && live.stream !== "off" ? (live.trades[symbol] ?? []).map((t) => fromBot(t, market)) : [];
  const rows = mergeTrades(trades, fromStream, TRADES_SHOWN);
  const now = useNow(1_000);
  if (!rows.length) return loading ? <Skeleton rows={20} /> : error ? <Notice tone="danger">Trades unavailable: {error}</Notice> : <Notice>No trades on {symbol} yet</Notice>;
  return (
    <div className="num flex h-full flex-col text-[12px]">
      <Head cols={["Price (USD)", `Size (${symbol})`, "Age"]} />
      <ul className="min-h-0 flex-1 overflow-y-auto">
        {rows.map((t) => (
          <li key={t.key} className={`grid h-5 grid-cols-3 items-center px-3 ${t.ours ? "bg-accent-soft" : ""}`} title={t.ours ? "Your fill" : t.takerSide === "buy" ? "Taker bought" : "Taker sold"}>
            <span className={`flex items-center gap-1 ${t.takerSide === "buy" ? "text-up" : "text-down"}`}>
              {t.ours && <span className="text-[10px] font-medium text-accent">You</span>}
              {price(t.price, decimals).slice(1)}
            </span>
            <span className="text-right">{amount(t.size, t.price)}</span>
            <span className="text-right text-muted" title={`Landed at ${time(t.t)} (block time)`}>
              {age(t.t, now)}
            </span>
          </li>
        ))}
      </ul>
      {fromStream.length > 0 && <p className="border-t border-border px-3 py-1 text-[11px] text-faint">Phoenix feed + your bot's fill stream</p>}
    </div>
  );
}

/** The current time, re-read every `everyMs` so ages tick. */
function useNow(everyMs: number): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(t);
  }, [everyMs]);
  return now;
}

function Head({ cols }: { cols: string[] }) {
  return (
    <div className="grid shrink-0 grid-cols-3 px-3 py-1.5 text-[11px] text-muted">
      {cols.map((c, i) => (
        <span key={c} className={i ? "text-right" : ""}>
          {c}
        </span>
      ))}
    </div>
  );
}

function Skeleton({ rows }: { rows: number }) {
  return (
    <div className="flex flex-col gap-1.5 px-3 py-2" aria-busy="true" aria-label="Loading">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="h-3.5 rounded bg-raised motion-safe:animate-pulse" />
      ))}
    </div>
  );
}

function Notice({ children, tone }: { children: ReactNode; tone?: "danger" }) {
  return <div className={`flex h-full items-center justify-center px-4 text-center text-[12px] ${tone === "danger" ? "text-danger" : "text-faint"}`}>{children}</div>;
}

function TabBtn({ on, onClick, children }: { on: boolean; onClick(): void; children: ReactNode }) {
  return (
    <button type="button" role="tab" aria-selected={on} onClick={onClick} className={`-mb-px border-b-2 py-2.5 text-[13px] font-medium ${on ? "border-accent text-foreground" : "border-transparent text-muted hover:text-foreground"}`}>
      {children}
    </button>
  );
}

/** A small chevron; `right` points toward the edge the panel hides into. */
export function Chevron({ dir }: { dir: "left" | "right" | "up" | "down" }) {
  const d = { left: "M10 4 6 8l4 4", right: "M6 4l4 4-4 4", up: "M4 10l4-4 4 4", down: "M4 6l4 4 4-4" }[dir];
  return (
    <svg viewBox="0 0 16 16" className="size-3.5" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d={d} />
    </svg>
  );
}
