import type { ClosePlan } from "../../../../src/closePlan.js";
import { type CloseResult, lotsToBase } from "../../lib/api.js";
import { amount, usd } from "../../lib/format.js";

/**
 * The CEX-style choice made when a grid stops: close at market, or keep the position. `plan` is the same
 * close plan the bot runs (src/closePlan.ts); the bot re-reads the position before sending, so the size is "≈".
 */
export function CloseChoice({ close, setClose, plan, market, mark, symbol, whole }: { close: boolean; setClose(v: boolean): void; plan: ClosePlan | null; market: { baseLotsDecimals: number }; mark: number | undefined; symbol: string; whole: boolean }) {
  const what = whole ? "Close the whole position at market" : "Close the grid's position at market";
  const detail =
    plan === null
      ? "position unknown: the bot reads it before sending"
      : "nothing" in plan
        ? `${plan.nothing[0]!.toUpperCase()}${plan.nothing.slice(1)}.`
        : `${plan.side} ≈ ${amount(lotsToBase(plan.lots, market), mark)} ${symbol} · ≈ ${usd(mark ? lotsToBase(plan.lots, market) * mark : null)} · reduce-only, at most 0.5 % through the book · re-read before sending`;
  return (
    <div className="grid gap-2">
      <Option checked={close} onSelect={() => setClose(true)} title={what} detail={detail} />
      <Option checked={!close} onSelect={() => setClose(false)} title="Keep the position open" detail="Only the grid's orders are cancelled. You can close it later from the position view." />
    </div>
  );
}

function Option({ checked, onSelect, title, detail }: { checked: boolean; onSelect(): void; title: string; detail: string }) {
  return (
    <label className={`flex cursor-pointer gap-3 rounded-xl border p-3 ${checked ? "border-accent bg-accent-soft" : "border-border hover:bg-secondary"}`}>
      <input type="radio" checked={checked} onChange={onSelect} className="mt-0.5 accent-[var(--color-accent)]" />
      <span>
        <span className="block font-medium">{title}</span>
        <span className="num mt-0.5 block text-[12px] text-muted">{detail}</span>
      </span>
    </label>
  );
}

/** One line saying what a close did, in base units of the market. */
export function closeOutcome(r: CloseResult | undefined, market: { baseLotsDecimals: number }, symbol: string): { text: string; bad: boolean } | null {
  if (!r) return null;
  if ("error" in r)
    return r.mayLand
      ? { text: `The close was sent but not confirmed (${r.error}). It may still land: check the position before trying again.`, bad: true }
      : { text: `Close failed: ${r.error}. The position is unchanged.`, bad: true };
  if ("nothing" in r) return { text: r.nothing[0]!.toUpperCase() + r.nothing.slice(1) + ".", bad: false };
  return { text: `Closed: ${r.side} ${lotsToBase(r.lots, market)} ${symbol} at market · ${r.signature.slice(0, 8)}…`, bad: false };
}
