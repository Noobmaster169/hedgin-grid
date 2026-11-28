// Rolling volume from Phoenix candles (pure).

/**
 * USD volume of the candles that started within the last `windowMs` (the forming candle included), from
 * Phoenix's `volumeQuote`. Null when there are no candles.
 */
export function rollingVolumeUsd(candles: readonly { time: number; volumeQuote?: number }[], nowMs: number, windowMs: number): number | null {
  if (!candles.length) return null;
  return candles.filter((c) => c.time >= nowMs - windowMs).reduce((sum, c) => sum + (Number.isFinite(c.volumeQuote) ? c.volumeQuote! : 0), 0);
}
