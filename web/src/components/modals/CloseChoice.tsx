import type { CloseResult } from "../../lib/api";
import { amount, usd } from "../../lib/format";

/** The CEX-style choice made when a grid stops: close at market, or keep the position. */
export function CloseChoice({ close, setClose, partBase, mark, symbol, whole }: { close: boolean; setClose(v: boolean): void; partBase: number | null; mark: number | undefined; symbol: string; whole: boolean }) {
  const what = whole ? "Close the whole position at market" : "Close the grid's position at market";
  const size = partBase === null ? "--" : `${amount(partBase, mark, { signed: true })} ${symbol}`;
  return (
    <div className="grid gap-2">
      <Option checked={close} onSelect={() => setClose(true)} title={what} detail={`${size} · ≈ ${usd(partBase === null || !mark ? null : Math.abs(partBase) * mark)} · reduce-only, at most 0.5 % through the book`} />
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

/** One line saying what a close did. */
export function closeOutcome(r: CloseResult | undefined): { text: string; bad: boolean } | null {
  if (!r) return null;
  if ("error" in r) return { text: `Close failed: ${r.error}. The position is unchanged.`, bad: true };
  if ("nothing" in r) return { text: r.nothing[0]!.toUpperCase() + r.nothing.slice(1) + ".", bad: false };
  return { text: `Closed: ${r.side} ${r.lots} lots at market · ${r.signature.slice(0, 8)}…`, bad: false };
}
