import { useEffect, useState } from "react";
import type { Level } from "../lib/book";
import { phoenixGet, phoenixSocket } from "../lib/phoenix-live";
import { type PhoenixTrade, type TradeRow, combineFills, fromPhoenix } from "../lib/trades";
import { useSocketStatus } from "./useCandles";

const FALLBACK_POLL_MS = 5_000;
const KEEP_TRADES = 60;

export interface Orderbook { bids: Level[]; asks: Level[]; at: number }

/** The market's order book from Phoenix's websocket (about one snapshot a second); REST every 5 s while it is down. */
export function useOrderbook(symbol: string): { book: Orderbook | null; error: string | null } {
  const status = useSocketStatus();
  const [state, setState] = useState<{ symbol: string; book: Orderbook | null; error: string | null }>({ symbol: "", book: null, error: null });
  useEffect(() => {
    if (!symbol) return;
    return phoenixSocket().subscribe(
      { channel: "orderbook", symbol },
      (m) => m.channel === "orderbook" && m.symbol === symbol,
      (m) => {
        const ob = m.orderbook as { bids: Level[]; asks: Level[] };
        setState({ symbol, book: { bids: ob.bids, asks: ob.asks, at: Date.now() }, error: null });
      },
    );
  }, [symbol]);
  useEffect(() => {
    if (!symbol || status === "live") return;
    let gone = false;
    const load = () =>
      phoenixGet<{ bids: Level[]; asks: Level[] }>(`/v1/view/orderbook/${encodeURIComponent(symbol)}`).then(
        (ob) => !gone && setState({ symbol, book: { bids: ob.bids, asks: ob.asks, at: Date.now() }, error: null }),
        (e: unknown) => !gone && setState((s) => ({ ...s, symbol, error: e instanceof Error ? e.message : String(e) })),
      );
    void load();
    const t = setInterval(load, FALLBACK_POLL_MS);
    return () => {
      gone = true;
      clearInterval(t);
    };
  }, [symbol, status]);
  const mine = state.symbol === symbol;
  return { book: mine ? state.book : null, error: mine ? state.error : null };
}

/** The market's latest trades: one REST page on load, then Phoenix's websocket (re-read from REST after a reconnect). */
export function useMarketTrades(symbol: string): { trades: TradeRow[]; loading: boolean; error: string | null } {
  const status = useSocketStatus();
  const [state, setState] = useState<{ symbol: string; trades: TradeRow[]; loading: boolean; error: string | null }>({ symbol: "", trades: [], loading: true, error: null });
  const add = (sym: string, rows: TradeRow[]) =>
    setState((s) => {
      const prev = s.symbol === sym ? s.trades : [];
      const seen = new Set(rows.map((r) => r.key));
      return { symbol: sym, loading: false, error: null, trades: [...rows, ...prev.filter((r) => !seen.has(r.key))].sort((a, b) => b.t - a.t).slice(0, KEEP_TRADES) };
    });
  // on load, and again once the socket is back, so trades missed while it was down still show
  useEffect(() => {
    if (!symbol || status === "connecting") return;
    let gone = false;
    phoenixGet<{ data: PhoenixTrade[] }>(`/v1/trades/${encodeURIComponent(symbol)}/fills?limit=${KEEP_TRADES}`).then(
      (r) => !gone && add(symbol, combineFills(r.data.map(fromPhoenix))),
      (e: unknown) => !gone && setState((s) => (s.symbol === symbol && s.trades.length ? s : { symbol, trades: [], loading: false, error: e instanceof Error ? e.message : String(e) })),
    );
    return () => {
      gone = true;
    };
  }, [symbol, status]);
  useEffect(() => {
    if (!symbol) return;
    return phoenixSocket().subscribe(
      { channel: "fills", marketSymbol: symbol },
      (m) => m.channel === "fills" && m.symbol === symbol,
      (m) => add(symbol, combineFills((m.fills as PhoenixTrade[]).map(fromPhoenix))),
    );
  }, [symbol]);
  const mine = state.symbol === symbol;
  return { trades: mine ? state.trades : [], loading: !mine || state.loading, error: mine ? state.error : null };
}
