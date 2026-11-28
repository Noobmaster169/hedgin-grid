import { useEffect, useState } from "react";
import { rollingVolumeUsd } from "../lib/volume.js";
import { phoenixGet } from "../lib/phoenix-live.js";

const HOUR = 3_600_000;
const REFRESH_MS = 30_000;

/** Rolling 1h and 4h USD volume for one market, from its last 48 five-minute candles (one free Phoenix request, every 30 s). */
export function useRecentVolume(symbol: string): { v1h: number | null; v4h: number | null } {
  const [v, setV] = useState<{ symbol: string; v1h: number | null; v4h: number | null }>({ symbol: "", v1h: null, v4h: null });
  useEffect(() => {
    if (!symbol) return;
    let gone = false;
    const load = () =>
      phoenixGet<{ time: number; volumeQuote?: number }[]>(`/v1/candles/${encodeURIComponent(symbol)}?timeframe=5m&limit=48`).then(
        (rows) => {
          if (gone) return;
          const now = Date.now();
          setV({ symbol, v1h: rollingVolumeUsd(rows, now, HOUR), v4h: rollingVolumeUsd(rows, now, 4 * HOUR) });
        },
        () => undefined,
      );
    void load();
    const t = setInterval(load, REFRESH_MS);
    return () => {
      gone = true;
      clearInterval(t);
    };
  }, [symbol]);
  // never show the previous market's numbers under a new symbol
  return v.symbol === symbol ? { v1h: v.v1h, v4h: v.v4h } : { v1h: null, v4h: null };
}
