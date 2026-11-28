import { useEffect, useState, useSyncExternalStore } from "react";
import { type Candle, type PhoenixCandle, type SocketStatus, markCandle, phoenixGet, phoenixSocket } from "../lib/phoenix-live";

export type Timeframe = "5m" | "15m" | "1h" | "4h" | "1d";
const LIMIT = 500;
const FALLBACK_POLL_MS = 5_000;

export function useSocketStatus(): SocketStatus {
  return useSyncExternalStore(
    (cb) => phoenixSocket().onStatus(cb),
    () => phoenixSocket().status,
    () => "connecting",
  );
}

/** Mark-price candles: REST history (ms → s), the socket's forming bar, REST polling while the socket is down. */
export function useCandles(symbol: string, tf: Timeframe): { candles: Candle[]; loading: boolean; error: string | null } {
  const status = useSocketStatus();
  const [state, setState] = useState<{ key: string; candles: Candle[]; error: string | null }>({ key: "", candles: [], error: null });
  const key = `${symbol}:${tf}`;

  useEffect(() => {
    if (!symbol) return;
    let gone = false;
    const load = async () => {
      try {
        const rows = await phoenixGet<PhoenixCandle[]>(`/v1/candles/${encodeURIComponent(symbol)}?timeframe=${tf}&limit=${LIMIT}`);
        const candles = rows
          .map((c) => markCandle(c, Math.floor(c.time / 1000)))
          .filter((c) => c.close > 0)
          .sort((a, b) => a.time - b.time)
          .filter((c, i, all) => i === 0 || c.time !== all[i - 1]!.time);
        if (!gone) setState({ key, candles, error: null });
      } catch (e) {
        if (!gone) setState((s) => ({ ...s, key, error: e instanceof Error ? e.message : String(e) }));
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
  return { candles: mine ? state.candles : [], loading: !mine || (!state.candles.length && !state.error), error: mine ? state.error : null };
}
