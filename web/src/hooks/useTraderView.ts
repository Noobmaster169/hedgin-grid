import { useEffect, useRef, useState } from "react";
import { phoenixGet, phoenixSocket } from "../lib/phoenix-live.js";
import { liveView, traderStateKey, viewForSymbol } from "./traderViewState.js";

interface Amount { ui: string }
interface RawPosition { symbol: string; positionSize: Amount; entryPrice: Amount; unrealizedPnl: Amount; positionValue: Amount; liquidationPrice: Amount | null; accumulatedFunding: Amount }
interface RawTrader { collateralBalance?: Amount; portfolioValue?: Amount; positions?: RawPosition[] }
export interface PositionView { size: number; entry: number; pnl: number; value: number; liq: number | null; funding: number }
export interface TraderView { collateral: number | null; equity: number | null; position: PositionView | null; at: number }

const num = (a: Amount | null | undefined) => (a ? Number(a.ui) : Number.NaN);
/** A safety net only: Phoenix's traderState push triggers every real re-read. */
const BACKSTOP_MS = 60_000;
const DEBOUNCE_MS = 400;

/**
 * Phoenix's view of the vault's trader for one market (display only; the bot's truth is its on-chain read).
 * Re-read when Phoenix pushes a change to the vault's collateral or positions (`traderState`, keyed by the
 * vault = authority), and once a minute as a backstop; between reads, P&L follows the live `mark`.
 */
export function useTraderView(trader: string | undefined, vault: string | undefined, symbol: string, mark: number | undefined): TraderView | null {
  const [view, setView] = useState<(TraderView & { symbol: string; markAtRead: number | undefined }) | null>(null);
  const markRef = useRef(mark);
  markRef.current = mark;
  const [nudge, setNudge] = useState(0);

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
        timer = setTimeout(() => setNudge((n) => n + 1), DEBOUNCE_MS);
      },
    );
    return () => {
      if (timer) clearTimeout(timer);
      off();
    };
  }, [vault]);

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
