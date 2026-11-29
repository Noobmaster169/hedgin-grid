import type { TraderView } from "../../hooks/useTraderView";
import type { BotState } from "../../lib/api";
import { ago, usd } from "../../lib/format";
import { FREE_HINT, SET_ASIDE_HINT } from "../../lib/wording";
import { Dialog } from "../Dialog";

type Line = { label: string; bot: string | null; phoenix: string | null; hint?: string };

/**
 * The account, side by side: the bot's own figures (from src/margin.ts, in the state push) and Phoenix's
 * (its trader view, read by the browser). Rows that mean the same thing are on one line.
 */
export function AccountModal({ open, onClose, account, budgetLeftUsd, view }: { open: boolean; onClose(): void; account: BotState["account"] | null; budgetLeftUsd: number | null; view: TraderView | null }) {
  const m = view?.margins;
  const lines: Line[] = [
    { label: "Collateral", bot: usd(account?.collateralUsd), phoenix: usd(view?.collateral) },
    { label: "Initial margin", bot: usd(account?.initialMarginUsd), phoenix: usd(m?.initialMargin), hint: "What is reserved for positions and resting orders. The bot's figure covers its grids only; Phoenix's covers the whole account, so a position held outside the grids makes them differ." },
    { label: "Equity (est.)", bot: usd(account?.equityUsd), phoenix: usd(view?.equity), hint: "The bot's: the collateral plus Phoenix's own unrealised P&L of the positions on its grids' markets (from the account read, at the bot's last prices); positions on other markets are left out. Phoenix's: its portfolio value, the figure it enforces with." },
    { label: "Maintenance margin (est.)", bot: usd(account?.maintenanceMarginUsd), phoenix: usd(m?.maintenanceMargin), hint: "Below this the account is liquidated. The bot's is half its initial margin, over its grids only." },
    { label: "Cancel margin (est.)", bot: usd(account?.cancelMarginUsd), phoenix: usd(m?.cancelMargin), hint: "Below this Phoenix cancels every resting order of the account. The bot's is three quarters of its initial margin, over its grids only; it warns when equity comes within a quarter of it." },
    { label: "Risk state", bot: null, phoenix: m?.riskState ?? "--" },
    { label: "Set aside for grids", bot: usd(account?.allocatedUsd), phoenix: null, hint: SET_ASIDE_HINT },
    { label: "Free", bot: usd(account?.freeUsd), phoenix: null, hint: `Equity (est.) − set aside: what a new grid may take. ${FREE_HINT}` },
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
      <p className="mt-3 text-[12px] text-muted">The bot's figures are its own estimates from Phoenix's rules; Phoenix's are what Phoenix enforces. If they differ by more than a few percent with no position outside the grids, trust Phoenix and tell the developer.</p>
    </Dialog>
  );
}
