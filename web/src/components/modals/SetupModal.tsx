import type { Estimate } from "../../lib/estimates";
import { amount, pct, price, usd } from "../../lib/format";
import { Dialog } from "../Dialog";

/** How the setup estimates are worked out, with this grid's numbers. */
export function SetupModal({ open, onClose, e, form, makerFee, maxLeverage, mark, decimals, symbol }: {
  open: boolean;
  onClose(): void;
  e: Estimate | null;
  form: { lower: number; upper: number; levels: number; usdPerOrder: number };
  makerFee: number;
  maxLeverage: number;
  mark: number | undefined;
  decimals: number;
  symbol: string;
}) {
  const rows: [string, string, string][] = e
    ? [
        ["Level spacing", price(e.spacing, decimals), `(upper − lower) ÷ levels`],
        ["Order size", `${amount(e.sizeBase, mark)} ${symbol}`, `$ per order ÷ mark, rounded down to a lot`],
        ["Maker fee", pct(makerFee, { signed: false }), "per fill; negative is a rebate"],
        ["Profit per round trip", usd(e.profitPerTrip), "spacing × size − fees on the buy and the sell"],
        ["Return per round trip", pct(e.pctPerTrip, { signed: false }), "profit ÷ the order's value"],
        ["Margin, roughly", usd(e.marginNeeded), `levels × $ per order ÷ ${maxLeverage}x max leverage`],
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
            grows as the price moves through it: up to {form.levels} orders' worth at the edges.
          </p>
        </>
      )}
    </Dialog>
  );
}
