import { useEffect, useRef, useState } from "react";
import { phoenixGet } from "../lib/phoenix-live.js";
import { liveView, viewForSymbol } from "./traderViewState.js";
import { useVaultChanges } from "./useVaultChanges.js";

interface Amount { ui: string }
interface RawPosition { symbol: string; positionSize: Amount; entryPrice: Amount; unrealizedPnl: Amount; positionValue: Amount; liquidationPrice: Amount | null; accumulatedFunding: Amount }
interface RawTrader { collateralBalance?: Amount; portfolioValue?: Amount; initialMargin?: Amount; maintenanceMargin?: Amount; cancelMargin?: Amount; riskState?: string; positions?: RawPosition[] }
export interface PositionView { size: number; entry: number; pnl: number; value: number; liq: number | null; funding: number }
/** Phoenix's own figures for the whole account (cross margin): what Phoenix enforces. Null when Phoenix didn't send one. */
export interface PhoenixMargins { initialMargin: number | null; maintenanceMargin: number | null; cancelMargin: number | null; riskState: string | null }
export interface TraderView { collateral: number | null; equity: number | null; position: PositionView | null; at: number; margins?: PhoenixMargins }

const num = (a: Amount | null | undefined) => (a ? Number(a.ui) : Number.NaN);
const orNull = (a: Amount | null | undefined) => (a && Number.isFinite(Number(a.ui)) ? Number(a.ui) : null);
/** A safety net only: Phoenix's traderState push triggers every real re-read. */
const BACKSTOP_MS = 60_000;

/**
 * Phoenix's view of the vault's trader for one market (display only; the bot's truth is its on-chain read).
 * Re-read when Phoenix pushes a change to the vault's collateral or positions (`traderState`, keyed by the
 * vault = authority), and once a minute as a backstop; between reads, P&L follows the live `mark`.
 */
export function useTraderView(trader: string | undefined, vault: string | undefined, symbol: string, mark: number | undefined): TraderView | null {
  const [view, setView] = useState<(TraderView & { symbol: string; markAtRead: number | undefined }) | null>(null);
  const markRef = useRef(mark);
  markRef.current = mark;
  const nudge = useVaultChanges(vault);

  useEffect(() => {
    if (!trader) return;
    let gone = false;
    const load = () =>
      phoenixGet<RawTrader>(`/v1/view/trader/${trader}`).then(
        (t) => {
          if (gone) return;
          const p = t.positions?.find((x) => x.symbol === symbol);
          const liq = p ? num(p.liquidationPrice) : Number.NaN;
          setView({
            symbol,
            markAtRead: markRef.current,
            collateral: t.collateralBalance ? num(t.collateralBalance) : null,
            equity: t.portfolioValue ? num(t.portfolioValue) : null,
            position: p && num(p.positionSize) !== 0 ? { size: num(p.positionSize), entry: num(p.entryPrice), pnl: num(p.unrealizedPnl), value: num(p.positionValue), liq: liq > 0 ? liq : null, funding: num(p.accumulatedFunding) } : null,
            at: Date.now(),
            margins: { initialMargin: orNull(t.initialMargin), maintenanceMargin: orNull(t.maintenanceMargin), cancelMargin: orNull(t.cancelMargin), riskState: typeof t.riskState === "string" ? t.riskState : null },
          });
        },
        () => undefined,
      );
    void load();
    const t = setInterval(load, BACKSTOP_MS);
    return () => {
      gone = true;
      clearInterval(t);
    };
  }, [trader, symbol, nudge]);

  const v = viewForSymbol(view, symbol);
  return liveView(v, view?.markAtRead, mark);
}
