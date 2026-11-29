import type { ShownState } from "../../lib/api";
import type { FillRow } from "../../lib/fills";
import { amount, price, time } from "../../lib/format";
import { Dialog } from "../Dialog";

/** Every fill on the market (Phoenix's history joined with the bot's records) and every engine notice, newest first. */
export function FillsModal({ open, onClose, state, symbol, fills, decimals }: { open: boolean; onClose(): void; state: ShownState | null; symbol: string; fills: FillRow[]; decimals: number }) {
  const rows = [
    ...fills.map((f) => ({ t: f.t, fill: f, msg: null as string | null })),
    ...(state?.fills ?? []).filter((l) => !/^fill: /.test(l.msg)).map((l) => ({ t: l.t, fill: null, msg: l.msg })),
  ].sort((a, b) => b.t - a.t);
  return (
    <Dialog open={open} onClose={onClose} title="Fills and activity" wide>
      {!rows.length && <p className="text-muted">Nothing yet.</p>}
      <ul className="num text-[12px]">
        {rows.map((r, i) => (
          <li key={r.fill?.key ?? i} className="flex gap-3 border-b border-border py-1.5 last:border-0">
            <span className="w-16 shrink-0 text-faint">{time(r.t)}</span>
            {r.fill ? (
              <span>
                <span className={r.fill.side === "buy" ? "text-up" : "text-down"}>{r.fill.side}</span> {amount(r.fill.size, r.fill.price)} {symbol} @ {price(r.fill.price, decimals)}
                <span className="text-muted"> · {r.fill.note}</span>
                {r.fill.source === "bot" && <span className="text-faint"> · not indexed yet</span>}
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
