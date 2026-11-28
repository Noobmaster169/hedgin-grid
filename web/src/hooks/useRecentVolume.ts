import { useEffect, useState } from "react";
import { mergeOlder } from "../lib/candles.js";
import { phoenixGet, phoenixSocket } from "../lib/phoenix-live.js";
import { rollingVolumeUsd } from "../lib/volume.js";
import { useSocketStatus } from "./useCandles.js";

const HOUR = 3_600_000;
const FALLBACK_POLL_MS = 30_000;
type Bar = { time: number; volumeQuote?: number };

/**
 * Rolling 1h and 4h USD volume for one market: its last 48 five-minute candles from REST once, then the
 * websocket's forming 5m candle (REST every 30 s only while the socket is down).
 */
export function useRecentVolume(symbol: string): { v1h: number | null; v4h: number | null } {
  const status = useSocketStatus();
  const [bars, setBars] = useState<{ symbol: string; rows: Bar[] }>({ symbol: "", rows: [] });
  useEffect(() => {
    if (!symbol) return;
    let gone = false;
    const load = () =>
      phoenixGet<Bar[]>(`/v1/candles/${encodeURIComponent(symbol)}?timeframe=5m&limit=48`).then(
        (rows) => !gone && setBars((b) => ({ symbol, rows: b.symbol === symbol ? mergeOlder(b.rows.filter((r) => rows.every((x) => x.time !== r.time)), rows) : rows })),
        () => undefined,
      );
    void load();
    if (status === "live") return () => void (gone = true);
    const t = setInterval(load, FALLBACK_POLL_MS);
    return () => {
      gone = true;
      clearInterval(t);
    };
  }, [symbol, status]);
  useEffect(() => {
    if (!symbol) return;
    return phoenixSocket().subscribe(
      { channel: "candles", symbol, timeframe: "5m" },
      (m) => m.channel === "candle" && m.symbol === symbol && m.timeframe === "5m",
      (m) => {
        const c = m.candle as { time: number; volumeQuote?: number };
        const bar = { time: c.time < 1e12 ? c.time * 1000 : c.time, volumeQuote: c.volumeQuote };
        setBars((b) => (b.symbol === symbol ? { symbol, rows: mergeOlder([bar], b.rows) } : b));
      },
    );
  }, [symbol]);
  // recomputed on every bar update (about once a second), so old bars leave the window on time
  if (bars.symbol !== symbol) return { v1h: null, v4h: null };
  const now = Date.now();
  return { v1h: rollingVolumeUsd(bars.rows, now, HOUR), v4h: rollingVolumeUsd(bars.rows, now, 4 * HOUR) };
}
