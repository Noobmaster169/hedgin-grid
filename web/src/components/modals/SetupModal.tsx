import type { Estimate } from "../../lib/estimates";
import { amount, pct, price, usd } from "../../lib/format";
import { Dialog } from "../Dialog";

/** How the setup estimates are worked out, with this grid's numbers. */
export function SetupModal({ open, onClose, e, form, makerFee, maxLeverage, mark, decimals, symbol }: {
  open: boolean;
  onClose(): void;
  e: Estimate | null;
  form: { lower: number; upper: number; levels: number; investment: number; leverage: number };
  makerFee: number;
  maxLeverage: number;
  mark: number | undefined;
  decimals: number;
  symbol: string;
}) {
  const rows: [string, string, string][] = e
    ? [
        ["Order size", `${usd(e.usdPerOrder)} = ${usd(form.investment)} × ${form.leverage}x ÷ ${form.levels}`, "investment × leverage ÷ grids"],
        ["Qty/Order", `${amount(e.sizeBase, mark)} ${symbol}`, "order size ÷ price, rounded down to a lot"],
        ["Level spacing", price(e.spacing, decimals), "(upper − lower) ÷ grids"],
        ["Maker fee", pct(makerFee, { signed: false }), "per fill; negative is a rebate"],
        ["Profit per round trip", usd(e.profitPerTrip), "spacing × qty − fees on the buy and the sell (mid-range)"],
        ["Profit/grid", `${pct(e.pctPerTripMin, { signed: false })} – ${pct(e.pctPerTripMax, { signed: false })}`, "per round trip ÷ one order's value, top to bottom of the range"],
        ["Est. liq. if price falls", e.liqDown === null ? "none" : price(e.liqDown, decimals), `all ${e.buyOrders} buys filled; investment vs maintenance margin`],
        ["Est. liq. if price rises", e.liqUp === null ? "none" : price(e.liqUp, decimals), `all ${e.sellOrders} sells filled`],
      ]
    : [];
  return (
    <Dialog open={open} onClose={onClose} title="Grid estimates">
      {!e ? (
        <p className="text-muted">Fill in a valid grid to see estimates.</p>
      ) : (
        <>
          <table className="w-full text-[12px]">
            <tbody>
              {rows.map(([k, v, how]) => (
                <tr key={k} className="border-b border-border last:border-0">
                  <td className="py-2 pr-3 text-muted">{k}</td>
                  <td className="num py-2 pr-3 text-right">{v}</td>
                  <td className="py-2 text-faint">{how}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="mt-3 text-[12px] text-muted">
            A round trip is one buy and the sell one level above it, both filled. The grid earns nothing while the price stays out of {price(form.lower, decimals)}–{price(form.upper, decimals)}, and holds a position that
            grows as the price moves through it: up to {e.buyOrders} buys' worth long at the bottom, {e.sellOrders} sells' worth short at the top.
          </p>
        </>
      )}
    </Dialog>
  );
}
