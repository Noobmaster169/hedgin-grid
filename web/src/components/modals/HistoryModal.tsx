import { useEffect, useState } from "react";
import { type GridRow, api } from "../../lib/api.js";
import { int, usd, when } from "../../lib/format.js";
import { Dialog } from "../Dialog.js";

/** How a stopped grid ended: who or what stopped it. */
export function howStopped(g: GridRow["grid"]): string {
  // a long or short grid whose opening order did not fill: it never traded (its reason says why)
  if (g.stoppedBy === "open-failed") return "Opening order did not fill";
  if (g.haltReason) return `Halted: ${g.haltReason.split(/[.;(]/)[0]!.trim()}`;
  if (g.stoppedBy === "user") return "You";
  if (g.stoppedBy === "stop-below") return "Stop price (below)";
  if (g.stoppedBy === "stop-above") return "Stop price (above)";
  return "--";
}

/** Stopped grids, newest first, from `GET /api/grids?status=all` (slim summaries), paged with `before`. */
export function HistoryModal({ open, onClose }: { open: boolean; onClose(): void }) {
  const [rows, setRows] = useState<GridRow[]>([]);
  // the id the next page starts before; null = no more
  const [next, setNext] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = async (before?: number) => {
    setBusy(true);
    setError(null);
    try {
      const page = await api.grids({ status: "all", before });
      // a page is up to 100 grids of every status; live ones are on the strip, not here
      const stopped = page.filter((r) => r.stoppedAt !== null && r.grid.status === "stopped");
      setRows((rs) => (before === undefined ? stopped : [...rs, ...stopped]));
      setNext(page.length >= 100 ? page[page.length - 1]!.id : null);
      setLoaded(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    if (open) void load();
  }, [open]);
  return (
    <Dialog open={open} onClose={onClose} title="Stopped grids" wide>
      {!loaded && busy && <p className="text-muted">Loading…</p>}
      {loaded && !rows.length && <p className="text-muted">No stopped grids yet.</p>}
      {rows.length > 0 && (
        <div className="overflow-x-auto">
          <table className="num w-full min-w-[620px] text-left text-[12px]">
            <thead>
              <tr className="text-muted">
                <th className="py-2 font-normal">Market</th>
                <th className="py-2 font-normal">Started</th>
                <th className="py-2 font-normal">Stopped</th>
                <th className="py-2 text-right font-normal">Round trips</th>
                <th className="py-2 text-right font-normal">Total P&L</th>
                <th className="py-2 pl-4 font-normal">How it stopped</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const t = r.pnl?.totalUsd ?? null;
                return (
                  <tr key={r.id} className="border-t border-border">
                    <td className="py-2 font-medium">
                      {r.grid.config.symbol} <span className="font-normal text-faint">#{r.id}</span>
                    </td>
                    <td className="text-muted">{when(r.grid.startedAt)}</td>
                    <td className="text-muted">{when(r.stoppedAt)}</td>
                    <td className="text-right">{int(r.grid.roundTrips)}</td>
                    <td className={`text-right ${t === null ? "text-muted" : t > 0 ? "text-up" : t < 0 ? "text-down" : ""}`}>{t === null ? "--" : `${t > 0 ? "+" : ""}${usd(t)}`}</td>
                    <td className={`max-w-[16rem] truncate pl-4 ${r.grid.haltReason ? "text-danger" : "text-muted"}`} title={r.grid.haltReason ?? undefined}>
                      {howStopped(r.grid)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {error && <p className="mt-2 text-[12px] text-danger">Could not load the history: {error}</p>}
      {(next !== null || error) && (
        <button type="button" disabled={busy} onClick={() => void load(error && !loaded ? undefined : (next ?? undefined))} className="mt-3 w-full rounded bg-secondary py-2 text-[12px] font-medium hover:bg-secondary-hover disabled:opacity-50">
          {busy ? "Loading…" : error ? "Try again" : "Load more"}
        </button>
      )}
    </Dialog>
  );
}
