import { type ReactNode, useState } from "react";
import type { TraderView } from "../hooks/useTraderView";
import { type BotState, lotsToBase, tickUsd } from "../lib/api";
import { amount, price, time, usd } from "../lib/format";

type Tab = "positions" | "orders" | "fills";

/**
 * CEX-style bottom panel: Positions, Open Orders and Fills, always on screen.
 * Position size comes from the bot's on-chain read while a grid runs on this market (the truth), else from
 * Phoenix; entry, P&L and liquidation always come from Phoenix's trader view.
 */
export function BottomPanel({ state, symbol, view, mark, decimals, onPosition, onFills }: {
  state: BotState | null;
  symbol: string;
  view: TraderView | null;
  mark: number | undefined;
  decimals: number;
  onPosition(): void;
  onFills(): void;
}) {
  const [tab, setTab] = useState<Tab>("positions");
  const g = state?.grid && state.grid.config.symbol === symbol ? state.grid : null;
  const live = g && g.status !== "stopped";
  const botLots = live ? state!.view.positionLots : null;
  const size = botLots !== null && g ? lotsToBase(botLots, g.market) : (view?.position?.size ?? null);
  const p = view?.position ?? null;
  const t = g ? tickUsd(g.market) : 0;
  const orders = live ? Object.entries(g.resting).map(([k, r]) => ({ k: Number(k), ...r })).sort((a, b) => b.priceTicks - a.priceTicks) : [];
  const fills = [...(g?.fills ?? [])].sort((a, b) => b.t - a.t);
  const hasPos = size !== null && size !== 0;

  return (
    <section className="flex h-[220px] shrink-0 flex-col border-t border-border bg-surface">
      <div className="flex items-center gap-6 border-b border-border px-4" role="tablist">
        <TabBtn on={tab === "positions"} onClick={() => setTab("positions")}>Positions ({hasPos ? 1 : 0})</TabBtn>
        <TabBtn on={tab === "orders"} onClick={() => setTab("orders")}>Open Orders ({orders.length})</TabBtn>
        <TabBtn on={tab === "fills"} onClick={() => setTab("fills")}>Fills ({fills.length})</TabBtn>
        {tab === "fills" && fills.length > 0 && (
          <button type="button" onClick={onFills} className="ml-auto text-[12px] text-muted hover:text-foreground">
            All fills ›
          </button>
        )}
      </div>
      <div className="min-h-0 flex-1 overflow-auto px-4">
        {tab === "positions" &&
          (hasPos ? (
            <Table head={["Symbol", "Size", "Entry Price", "Mark Price", "Liq. Price", "Unrealized PnL", "Funding", ""]}>
              <tr className="border-t border-border">
                <td className="py-2.5">
                  <span className={`mr-2 inline-block h-4 w-1 align-middle ${size! > 0 ? "bg-up" : "bg-down"}`} />
                  {symbol}USD <span className="text-muted">Perp · Cross</span>
                </td>
                <td className={size! > 0 ? "text-up" : "text-down"}>{amount(size, mark, { signed: true })} {symbol}</td>
                <td>{p ? price(p.entry, decimals) : "--"}</td>
                <td>{price(mark, decimals)}</td>
                <td className="text-warning">{p?.liq ? price(p.liq, decimals) : "--"}</td>
                <td className={p ? (p.pnl >= 0 ? "text-up" : "text-down") : ""}>{p ? usd(p.pnl) : "--"}</td>
                <td>{p ? usd(p.funding) : "--"}</td>
                <td className="text-right">
                  <button type="button" onClick={onPosition} className="rounded bg-secondary px-3 py-1 text-[12px] hover:bg-secondary-hover">
                    Details / Close
                  </button>
                </td>
              </tr>
            </Table>
          ) : (
            <Empty>No open position on {symbol}</Empty>
          ))}
        {tab === "orders" &&
          (orders.length ? (
            <Table head={["Level", "Side", "Price", "Amount", "Type"]}>
              {orders.map((o) => (
                <tr key={o.k} className="border-t border-border">
                  <td className="py-2 text-muted">{o.k}</td>
                  <td className={o.side === "buy" ? "text-up" : "text-down"}>{o.side === "buy" ? "Buy" : "Sell"}</td>
                  <td>{price(o.priceTicks * t, decimals)}</td>
                  <td>{amount(lotsToBase(o.remainingLots, g!.market), mark)} {symbol}</td>
                  <td className="text-muted">Limit · post-only{o.counter ? " · counter" : ""}</td>
                </tr>
              ))}
            </Table>
          ) : (
            <Empty>No open orders</Empty>
          ))}
        {tab === "fills" &&
          (fills.length ? (
            <Table head={["Time", "Side", "Price", "Amount", "Counter order"]}>
              {fills.slice(0, 50).map((f, i) => (
                <tr key={`${f.t}:${i}`} className="border-t border-border">
                  <td className="py-2 text-muted">{time(f.t)}</td>
                  <td className={f.side === "buy" ? "text-up" : "text-down"}>{f.side === "buy" ? "Buy" : "Sell"}</td>
                  <td>{price(f.priceTicks * t, decimals)}</td>
                  <td>{amount(lotsToBase(f.lots, g!.market), mark)} {symbol}</td>
                  <td className="text-muted">{f.counter ? `${f.counter.side} @ ${price(f.counter.priceTicks * t, decimals)}` : "--"}</td>
                </tr>
              ))}
            </Table>
          ) : (
            <Empty>No fills yet</Empty>
          ))}
      </div>
    </section>
  );
}

function TabBtn({ on, onClick, children }: { on: boolean; onClick(): void; children: ReactNode }) {
  return (
    <button type="button" role="tab" aria-selected={on} onClick={onClick} className={`-mb-px border-b-2 py-2.5 text-[13px] font-medium ${on ? "border-accent text-foreground" : "border-transparent text-muted hover:text-foreground"}`}>
      {children}
    </button>
  );
}

function Table({ head, children }: { head: string[]; children: ReactNode }) {
  return (
    <table className="num w-full min-w-[640px] text-left text-[12px]">
      <thead>
        <tr className="text-muted">
          {head.map((h, i) => (
            <th key={i} className="py-2 font-normal">
              {h}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>{children}</tbody>
    </table>
  );
}

function Empty({ children }: { children: ReactNode }) {
  return <div className="flex h-full items-center justify-center text-[12px] text-faint">{children}</div>;
}
