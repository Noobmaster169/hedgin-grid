import { useCallback, useEffect, useState } from "react";
import { type BotState, type Market, api } from "../lib/api";

const FALLBACK_POLL_MS = 5_000;
export type PushStatus = "live" | "polling";

/**
 * The bot's state, pushed by the bot on every change (server-sent events on /api/events). While that stream
 * is down the page polls every 5 s until the browser reconnects it. `refresh` re-reads at once (after an action).
 */
export function useBotState() {
  const [state, setState] = useState<BotState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [push, setPush] = useState<PushStatus>("polling");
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
    let poll: ReturnType<typeof setInterval> | null = null;
    const startPolling = () => {
      setPush("polling");
      poll ??= setInterval(refresh, FALLBACK_POLL_MS);
    };
    const stopPolling = () => {
      setPush("live");
      if (poll) clearInterval(poll);
      poll = null;
    };
    if (typeof EventSource === "undefined") {
      startPolling();
      return () => void (poll && clearInterval(poll));
    }
    // the browser reconnects an EventSource by itself; polling covers the gap
    const es = new EventSource("/api/events");
    es.onopen = stopPolling;
    es.onmessage = (e) => {
      try {
        setState(JSON.parse(e.data as string) as BotState);
        setError(null);
        stopPolling();
      } catch {}
    };
    es.onerror = startPolling;
    return () => {
      es.close();
      if (poll) clearInterval(poll);
    };
  }, [refresh]);
  return { state, error, refresh, push };
}

/** The active markets, loaded once. */
export function useMarkets(): Market[] {
  const [markets, setMarkets] = useState<Market[]>([]);
  useEffect(() => {
    api.markets().then(setMarkets, () => setMarkets([]));
  }, []);
  return markets;
}
