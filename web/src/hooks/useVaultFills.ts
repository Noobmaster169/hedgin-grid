import { useEffect, useState } from "react";
import type { PhoenixFill } from "../lib/fills.js";
import { phoenixGet } from "../lib/phoenix-live.js";
import { useVaultChanges } from "./useVaultChanges.js";

const LIMIT = 100;
const BACKSTOP_MS = 60_000;
/** Phoenix indexes a fill a few seconds after the vault's state changes: read again once it surely has. */
const REREAD_MS = 5_000;

/** The vault's fills on one market from Phoenix's indexed history: re-read on each vault change, and once a minute. */
export function useVaultFills(vault: string | undefined, symbol: string): { fills: PhoenixFill[]; error: string | null } {
  const changes = useVaultChanges(vault);
  const [state, setState] = useState<{ key: string; fills: PhoenixFill[]; error: string | null }>({ key: "", fills: [], error: null });
  const key = `${vault}:${symbol}`;
  useEffect(() => {
    if (!vault || !symbol) return;
    let gone = false;
    const load = () =>
      phoenixGet<{ data: PhoenixFill[] }>(`/v1/trader/${vault}/trades-history?marketSymbol=${encodeURIComponent(symbol)}&limit=${LIMIT}`).then(
        (r) => !gone && setState({ key, fills: r.data, error: null }),
        (e: unknown) => !gone && setState((s) => ({ key, fills: s.key === key ? s.fills : [], error: e instanceof Error ? e.message : String(e) })),
      );
    void load();
    const again = setTimeout(load, REREAD_MS);
    const t = setInterval(load, BACKSTOP_MS);
    return () => {
      gone = true;
      clearTimeout(again);
      clearInterval(t);
    };
  }, [vault, symbol, key, changes]);
  return state.key === key ? { fills: state.fills, error: state.error } : { fills: [], error: null };
}
