import { type GridStateJson, lotsToBase, tickUsd } from "../../lib/api";
import { amount, price } from "../../lib/format";
import { Dialog } from "../Dialog";

/** The grid's levels, top to bottom, with the order resting on each. */
export function LevelsModal({ open, onClose, grid, decimals, mark }: { open: boolean; onClose(): void; grid: GridStateJson; decimals: number; mark: number | undefined }) {
  const t = tickUsd(grid.market);
  const rows = grid.levelTicks.map((ticks, k) => ({ k, ticks, r: grid.resting[String(k)] })).reverse();
  return (
    <Dialog open={open} onClose={onClose} title={`Grid levels · ${grid.config.symbol}`}>
      <table className="num w-full text-[12px]">
        <thead>
          <tr className="text-left text-muted">
            <th className="pb-2 font-normal">#</th>
            <th className="pb-2 text-right font-normal">price</th>
            <th className="pb-2 pl-4 font-normal">order</th>
            <th className="pb-2 text-right font-normal">remaining</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(({ k, ticks, r }) => (
            <tr key={k} className={`border-t border-border ${k === grid.e ? "bg-accent-soft" : ""}`}>
              <td className="py-1.5 text-faint">{k}</td>
              <td className="py-1.5 text-right">{price(ticks * t, decimals)}</td>
              <td className="py-1.5 pl-4">
                {k === grid.e ? (
                  <span className="text-muted">empty (price is here)</span>
                ) : r ? (
                  <span className={r.side === "buy" ? "text-up" : "text-down"}>
                    {r.side}
                    {r.priceTicks !== ticks && <span className="text-muted"> rests @ {price(r.priceTicks * t, decimals)}</span>}
                  </span>
                ) : (
                  <span className="text-warning">missing, the next check re-places it</span>
                )}
              </td>
              <td className="py-1.5 text-right">{r && k !== grid.e ? amount(lotsToBase(r.remainingLots, grid.market), mark) : ""}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Dialog>
  );
}
