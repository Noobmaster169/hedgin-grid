import { useEffect, useState } from "react";
import { phoenixGet } from "../lib/phoenix-live.js";
import { viewForSymbol } from "./traderViewState.js";

interface Amount { ui: string }
interface RawPosition { symbol: string; positionSize: Amount; entryPrice: Amount; unrealizedPnl: Amount; positionValue: Amount; liquidationPrice: Amount | null; accumulatedFunding: Amount }
interface RawTrader { collateralBalance?: Amount; portfolioValue?: Amount; positions?: RawPosition[] }
export interface PositionView { size: number; entry: number; pnl: number; value: number; liq: number | null; funding: number }
export interface TraderView { collateral: number | null; equity: number | null; position: PositionView | null; at: number }

const num = (a: Amount | null | undefined) => (a ? Number(a.ui) : Number.NaN);

/** Phoenix's view of the vault's trader for one market (display only; the bot's truth is its on-chain read). */
export function useTraderView(trader: string | undefined, symbol: string, everyMs = 10_000): TraderView | null {
  const [view, setView] = useState<(TraderView & { symbol: string }) | null>(null);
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
            collateral: t.collateralBalance ? num(t.collateralBalance) : null,
            equity: t.portfolioValue ? num(t.portfolioValue) : null,
            position: p && num(p.positionSize) !== 0 ? { size: num(p.positionSize), entry: num(p.entryPrice), pnl: num(p.unrealizedPnl), value: num(p.positionValue), liq: liq > 0 ? liq : null, funding: num(p.accumulatedFunding) } : null,
            at: Date.now(),
          });
        },
        () => undefined,
      );
    void load();
    const t = setInterval(load, everyMs);
    return () => {
      gone = true;
      clearInterval(t);
    };
  }, [trader, symbol, everyMs]);
  return viewForSymbol(view, symbol);
}
