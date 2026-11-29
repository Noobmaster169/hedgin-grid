import { useEffect, useState } from "react";
import { phoenixSocket } from "../lib/phoenix-live.js";
import { traderStateKey } from "./traderViewState.js";

const DEBOUNCE_MS = 400;

/**
 * A number that goes up each time Phoenix pushes a change to the vault's collateral or positions (the
 * `traderState` channel, keyed by the vault as authority). Every fill changes the position, so readers of
 * Phoenix's trader view and trade history re-read on it instead of polling.
 */
export function useVaultChanges(vault: string | undefined): number {
  const [n, setN] = useState(0);
  useEffect(() => {
    if (!vault) return;
    let last = "";
    let timer: ReturnType<typeof setTimeout> | null = null;
    const off = phoenixSocket().subscribe(
      { channel: "traderState", authority: vault, traderPdaIndex: 0 },
      (m) => m.channel === "traderState" && m.authority === vault,
      (m) => {
        const key = traderStateKey(m as never);
        if (key === last) return;
        last = key;
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => setN((x) => x + 1), DEBOUNCE_MS);
      },
    );
    return () => {
      if (timer) clearTimeout(timer);
      off();
    };
  }, [vault]);
  return n;
}
