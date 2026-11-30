import type { TraderView } from "../../hooks/useTraderView";
import type { BotState } from "../../lib/api";
import { ago, usd } from "../../lib/format";
import { outsideUnpriced } from "../../lib/gridsView";
import { EQUITY_HINT, FREE_HINT, OUTSIDE_UNPRICED, SET_ASIDE_HINT } from "../../lib/wording";
import { Dialog } from "../Dialog";

type Line = { label: string; bot: string | null; phoenix: string | null; hint?: string };

/**
 * The account, side by side: the bot's own figures (from src/margin.ts, in the state push) and Phoenix's
 * (its trader view, read by the browser). Rows that mean the same thing are on one line.
 */
export function AccountModal({ open, onClose, account, budgetLeftUsd, view }: { open: boolean; onClose(): void; account: BotState["account"] | null; budgetLeftUsd: number | null; view: TraderView | null }) {
  const m = view?.margins;
  const outside = account?.outside ?? [];
  const unpriced = outsideUnpriced(account);
  const lines: Line[] = [
    { label: "Collateral", bot: usd(account?.collateralUsd), phoenix: usd(view?.collateral) },
    { label: "Initial margin", bot: usd(account?.initialMarginUsd), phoenix: usd(m?.initialMargin), hint: "What is reserved for positions and resting orders. The bot's covers its grids and every other open position (resting orders count only on a grid's market); a position you held on a grid's market before the grid started is counted only for the grid's part." },
    { label: "Equity (est.)", bot: usd(account?.equityUsd), phoenix: usd(view?.equity), hint: EQUITY_HINT },
    { label: "Maintenance margin (est.)", bot: usd(account?.maintenanceMarginUsd), phoenix: usd(m?.maintenanceMargin), hint: "Below this the account is liquidated. The bot's is half its initial margin." },
    { label: "Cancel margin (est.)", bot: usd(account?.cancelMarginUsd), phoenix: usd(m?.cancelMargin), hint: "Below this Phoenix cancels every resting order of the account. The bot's is three quarters of its initial margin; it warns when equity comes within a quarter of it." },
    { label: "Risk state", bot: null, phoenix: m?.riskState ?? "--" },
    { label: "Set aside", bot: usd(account?.allocatedUsd), phoenix: null, hint: SET_ASIDE_HINT },
    ...((account?.outsideMarginUsd ?? 0) > 0 ? [{ label: "Margin of other positions (est.)", bot: usd(account?.outsideMarginUsd), phoenix: null, hint: `The initial margin of your open positions on markets with no grid (${outside.map((o) => o.symbol).join(", ")}), at Phoenix's mark price ÷ max leverage. It is part of Set aside.` }] : []),
    { label: "Free", bot: unpriced ? "--" : usd(account?.freeUsd), phoenix: null, hint: `Equity (est.) − set aside: what a new grid may take. ${FREE_HINT}` },
    { label: "Budget left (all grids)", bot: budgetLeftUsd === null ? "--" : usd(budgetLeftUsd), phoenix: null, hint: "Each grid's budget left, added up" },
  ];
  return (
    <Dialog open={open} onClose={onClose} title="Account (cross margin)">
      <table className="num w-full text-[12px]">
        <thead>
          <tr className="text-muted">
            <th className="pb-2 text-left font-normal" />
            <th className="pb-2 text-right font-medium">The bot</th>
            <th className="pb-2 text-right font-medium">Phoenix</th>
          </tr>
        </thead>
        <tbody>
          {lines.map((l) => (
            <tr key={l.label} className="border-t border-border">
              <td className="py-1.5 pr-3 text-muted" title={l.hint}>
                {l.label}
              </td>
              <td className="py-1.5 text-right">{l.bot ?? <span className="text-faint">·</span>}</td>
              <td className="py-1.5 pl-4 text-right">{l.phoenix ?? <span className="text-faint">·</span>}</td>
            </tr>
          ))}
          <tr className="border-t border-border text-[11px] text-faint">
            <td className="py-1.5 pr-3">Read</td>
            <td className="py-1.5 text-right">{account?.at ? ago(account.at) : "--"}</td>
            <td className="py-1.5 pl-4 text-right">{view ? ago(view.at) : "--"}</td>
          </tr>
        </tbody>
      </table>
      {outside.length > 0 && <p className="mt-3 text-[12px] text-muted">Positions outside your grids: {outside.map((o) => `${o.symbol}${o.priced ? "" : " (no price)"}`).join(", ")}.</p>}
      {unpriced && <p className="mt-2 text-[12px] text-warning">{OUTSIDE_UNPRICED}</p>}
      <p className="mt-3 text-[12px] text-muted">The bot's figures are its own estimates from Phoenix's rules; Phoenix's are what Phoenix enforces. If they differ by more than a few percent (with no position held on a grid's market from before its grid), trust Phoenix and tell the developer.</p>
    </Dialog>
  );
}
