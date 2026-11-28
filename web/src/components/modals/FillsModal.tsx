import { type BotState, lotsToBase, tickUsd } from "../../lib/api";
import { amount, price, time } from "../../lib/format";
import { Dialog } from "../Dialog";

/** Every fill and every engine notice, newest first. */
export function FillsModal({ open, onClose, state, decimals }: { open: boolean; onClose(): void; state: BotState | null; decimals: number }) {
  const g = state?.grid;
  const t = g ? tickUsd(g.market) : 0;
  const rows = [
    ...(g?.fills ?? []).map((f) => ({ t: f.t, fill: f, msg: null as string | null })),
    ...(state?.fills ?? []).filter((l) => !/^fill: /.test(l.msg)).map((l) => ({ t: l.t, fill: null, msg: l.msg })),
  ].sort((a, b) => b.t - a.t);
  return (
    <Dialog open={open} onClose={onClose} title="Fills and activity" wide>
      {!rows.length && <p className="text-muted">Nothing yet.</p>}
      <ul className="num text-[12px]">
        {rows.map((r, i) => (
          <li key={i} className="flex gap-3 border-b border-border py-1.5 last:border-0">
            <span className="w-16 shrink-0 text-faint">{time(r.t)}</span>
            {r.fill ? (
              <span>
                <span className={r.fill.side === "buy" ? "text-up" : "text-down"}>{r.fill.side}</span> {amount(lotsToBase(r.fill.lots, g!.market))} {g!.config.symbol} @ {price(r.fill.priceTicks * t, decimals)}
                {r.fill.counter ? <span className="text-muted"> → {r.fill.counter.side} placed @ {price(r.fill.counter.priceTicks * t, decimals)}</span> : <span className="text-faint"> (partial)</span>}
              </span>
            ) : (
              <span className={/^HALT|failed/.test(r.msg!) ? "text-danger" : "text-muted"}>{r.msg}</span>
            )}
          </li>
        ))}
      </ul>
    </Dialog>
  );
}
