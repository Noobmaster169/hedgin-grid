import { useCallback, useEffect, useState } from "react";
import { type BotState, type Market, api } from "../lib/api";

/** The bot's state, polled every 2 s; `refresh` re-reads at once (after an action). */
export function useBotState() {
  const [state, setState] = useState<BotState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const refresh = useCallback(async () => {
    try {
      setState(await api.state());
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);
  useEffect(() => {
    void refresh();
    const t = setInterval(refresh, 2_000);
    return () => clearInterval(t);
  }, [refresh]);
  return { state, error, refresh };
}

/** The active markets, loaded once. */
export function useMarkets(): Market[] {
  const [markets, setMarkets] = useState<Market[]>([]);
  useEffect(() => {
    api.markets().then(setMarkets, () => setMarkets([]));
  }, []);
  return markets;
}
