import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { mergeOlder } from "../lib/candles.js";
import { type Candle, type PhoenixCandle, type SocketStatus, markCandle, phoenixGet, phoenixSocket } from "../lib/phoenix-live";

export type Timeframe = "5m" | "15m" | "1h" | "4h" | "1d";
/** Bars per request: the first load (~3.5 days on 5m) and each older page fetched as the user scrolls left. */
const LIMIT = 1000;
const FALLBACK_POLL_MS = 5_000;

export function useSocketStatus(): SocketStatus {
  return useSyncExternalStore(
    (cb) => phoenixSocket().onStatus(cb),
    () => phoenixSocket().status,
    () => "connecting",
  );
}

/** One page of mark candles from Phoenix, ascending, in seconds; `endMs` pages back from that time. */
async function page(symbol: string, tf: Timeframe, endMs?: number): Promise<Candle[]> {
  const end = endMs === undefined ? "" : `&endTime=${endMs}`;
  const rows = await phoenixGet<PhoenixCandle[]>(`/v1/candles/${encodeURIComponent(symbol)}?timeframe=${tf}&limit=${LIMIT}${end}`);
  return rows
    .map((c) => markCandle(c, Math.floor(c.time / 1000)))
    .filter((c) => c.close > 0)
    .sort((a, b) => a.time - b.time)
    .filter((c, i, all) => i === 0 || c.time !== all[i - 1]!.time);
}

/**
 * Mark-price candles: the latest REST page (ms → s), older pages on demand (`loadOlder`, as the user scrolls
 * left), the socket's forming bar, and REST polling while the socket is down. `exhausted`: no older data exists.
 */
export function useCandles(symbol: string, tf: Timeframe): { candles: Candle[]; loading: boolean; error: string | null; exhausted: boolean; loadOlder(): void } {
  const status = useSocketStatus();
  const [state, setState] = useState<{ key: string; candles: Candle[]; error: string | null; exhausted: boolean }>({ key: "", candles: [], error: null, exhausted: false });
  const key = `${symbol}:${tf}`;
  const stateRef = useRef(state);
  stateRef.current = state;
  const fetchingOlder = useRef("");

  const loadOlder = useCallback(() => {
    const s = stateRef.current;
    if (s.key !== key || s.exhausted || !s.candles.length || fetchingOlder.current === key) return;
    fetchingOlder.current = key;
    const oldestMs = s.candles[0]!.time * 1000;
    page(symbol, tf, oldestMs - 1).then(
      (older) => {
        fetchingOlder.current = "";
        setState((cur) => (cur.key !== key ? cur : older.length ? { ...cur, candles: mergeOlder(cur.candles, older) } : { ...cur, exhausted: true }));
      },
      () => {
        fetchingOlder.current = "";
      },
    );
  }, [key, symbol, tf]);

  useEffect(() => {
    if (!symbol) return;
    let gone = false;
    const load = async () => {
      try {
        const latest = await page(symbol, tf);
        // a refresh keeps any older pages already loaded; the fresh bars win where they overlap
        if (!gone) setState((s) => (s.key === key ? { ...s, candles: mergeOlder(latest, s.candles), error: null } : { key, candles: latest, error: null, exhausted: false }));
      } catch (e) {
        if (!gone) setState((s) => (s.key === key ? { ...s, error: e instanceof Error ? e.message : String(e) } : { key, candles: [], error: e instanceof Error ? e.message : String(e), exhausted: false }));
      }
    };
    void load();
    const poll = status === "live" ? null : setInterval(load, FALLBACK_POLL_MS);
    return () => {
      gone = true;
      if (poll) clearInterval(poll);
    };
  }, [symbol, tf, key, status]);

  useEffect(() => {
    if (!symbol) return;
    return phoenixSocket().subscribe(
      { channel: "candles", symbol, timeframe: tf },
      (m) => m.channel === "candle" && m.symbol === symbol && m.timeframe === tf,
      (m) => {
        const c = m.candle as PhoenixCandle;
        const bar = markCandle(c, c.time > 1e12 ? Math.floor(c.time / 1000) : c.time);
        setState((s) => {
          if (s.key !== key || !s.candles.length) return s;
          const last = s.candles[s.candles.length - 1]!;
          if (bar.time < last.time) return s;
          return { ...s, candles: bar.time === last.time ? [...s.candles.slice(0, -1), bar] : [...s.candles, bar] };
        });
      },
    );
  }, [symbol, tf, key]);

  const mine = state.key === key;
  return { candles: mine ? state.candles : [], loading: !mine || (!state.candles.length && !state.error), error: mine ? state.error : null, exhausted: mine && state.exhausted, loadOlder };
}
