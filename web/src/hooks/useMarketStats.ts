import { useEffect, useState } from "react";
import { phoenixGet, phoenixSocket } from "../lib/phoenix-live";
import { useSocketStatus } from "./useCandles";

/** `openInterest` is in base units; `fundingRate` is Phoenix's hourly rate in percent. */
export interface MarketStats { mark: number; oracle: number; prevDayMark: number; dayVolumeUsd: number; openInterest: number; fundingRate: number }
interface RestStats { symbol: string; mark_price: number; oracle_price: number; prev_day_mark_price: number; day_volume_usd: number; open_interest: number; current_funding_rate: number }
const FALLBACK_POLL_MS = 5_000;

/** Every market's stats: Phoenix's REST snapshot, then the socket's per-second updates (REST polls while it is down). */
export function useMarketStats(): Map<string, MarketStats> {
  const status = useSocketStatus();
  const [stats, setStats] = useState(() => new Map<string, MarketStats>());
  useEffect(() => {
    const load = () =>
      phoenixGet<{ markets: RestStats[] }>("/v1/markets/stats/latest").then(
        (r) =>
          setStats((prev) => {
            const next = new Map(prev);
            for (const m of r.markets) next.set(m.symbol, { mark: m.mark_price, oracle: m.oracle_price, prevDayMark: m.prev_day_mark_price, dayVolumeUsd: m.day_volume_usd, openInterest: m.open_interest, fundingRate: m.current_funding_rate });
            return next;
          }),
        () => undefined,
      );
    void load();
    if (status === "live") return;
    const t = setInterval(load, FALLBACK_POLL_MS);
    return () => clearInterval(t);
  }, [status]);
  useEffect(
    () =>
      phoenixSocket().subscribe(
        { channel: "marketStats" },
        (m) => m.channel === "marketStats",
        (m) =>
          setStats((prev) =>
            new Map(prev).set(m.symbol as string, {
              mark: m.markPrice as number,
              oracle: m.oraclePrice as number,
              prevDayMark: m.prevDayMarkPrice as number,
              dayVolumeUsd: m.dayVolumeUsd as number,
              openInterest: m.openInterest as number,
              fundingRate: m.currentFundingRate as number,
            }),
          ),
      ),
    [],
  );
  return stats;
}

export const change24h = (s: MarketStats | undefined) => (s && s.prevDayMark > 0 ? s.mark / s.prevDayMark - 1 : null);
