import { useEffect, useMemo, useState } from "react";
import { type FillRecord, type LiveGrid, type Market, api } from "../../lib/api";
import { type PhoenixFill, mergeFills } from "../../lib/fills";
import { amount, price, time, when } from "../../lib/format";
import { Dialog } from "../Dialog";

/**
 * Every fill on the market (Phoenix's history joined with the bot's records) and the grid's engine notices,
 * newest first. The bot's records of the selected grid are paged from `/api/grids/:id/fills` ("Load more"):
 * the state push carries only its newest 100.
 */
export function FillsModal({ open, onClose, grid, phoenix, market, symbol, decimals }: { open: boolean; onClose(): void; grid: LiveGrid | null; phoenix: PhoenixFill[]; market: Market | undefined; symbol: string; decimals: number }) {
  const id = grid?.id ?? null;
  const [pages, setPages] = useState<{ id: number; rows: FillRecord[]; next: number | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = async (gridId: number, before?: number) => {
    setBusy(true);
    setError(null);
    try {
      const r = await api.fills(gridId, before);
      setPages((p) => ({ id: gridId, rows: before !== undefined && p?.id === gridId ? [...p.rows, ...r.rows] : r.rows, next: r.next }));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  // the newest page each time it opens (the push may have moved on since)
  useEffect(() => {
    if (open && id !== null) void load(id);
    if (!open) setPages(null);
  }, [open, id]);
  const bot = pages && pages.id === id ? pages.rows : (grid?.grid.fills ?? []);
  const rows = useMemo(() => {
    const fills = market ? mergeFills(phoenix, bot, market, (v) => price(v, decimals)) : [];
    return [
      ...fills.map((f) => ({ t: f.t, fill: f, msg: null as string | null })),
      ...(grid?.log ?? []).filter((l) => !/^fill: /.test(l.msg)).map((l) => ({ t: l.t, fill: null, msg: l.msg })),
    ].sort((a, b) => b.t - a.t);
  }, [phoenix, bot, market, decimals, grid]);
  // Phoenix's history is read 100 deep: an older record of the bot's is beyond it, not "not indexed yet"
  const phoenixFrom = phoenix.length >= 100 ? Math.min(...phoenix.map((p) => Date.parse(p.timestamp))) : null;
  const more = pages && pages.id === id ? pages.next : null;
  return (
    <Dialog open={open} onClose={onClose} title={`Fills and activity · ${symbol}`} wide>
      {!rows.length && !busy && <p className="text-muted">Nothing yet.</p>}
      <ul className="num text-[12px]">
        {rows.map((r, i) => (
          <li key={r.fill?.key ?? `log${i}`} className="flex gap-3 border-b border-border py-1.5 last:border-0">
            <span className="w-24 shrink-0 text-faint">{new Date(r.t).toDateString() === new Date().toDateString() ? time(r.t) : when(r.t)}</span>
            {r.fill ? (
              <span>
                <span className={r.fill.side === "buy" ? "text-up" : "text-down"}>{r.fill.side}</span> {amount(r.fill.size, r.fill.price)} {symbol} @ {price(r.fill.price, decimals)}
                <span className="text-muted"> · {r.fill.note}</span>
                {r.fill.source === "bot" && <span className="text-faint">{phoenixFrom !== null && r.fill.t < phoenixFrom ? " · the bot's record" : " · not indexed yet"}</span>}
              </span>
            ) : (
              <span className={/^HALT|failed/.test(r.msg!) ? "text-danger" : "text-muted"}>{r.msg}</span>
            )}
          </li>
        ))}
      </ul>
      {error && <p className="mt-2 text-[12px] text-danger">Could not load the bot's fills: {error}</p>}
      {id !== null && (more !== null || busy || error) && (
        <button type="button" disabled={busy} onClick={() => void load(id, more ?? undefined)} className="mt-3 w-full rounded bg-secondary py-2 text-[12px] font-medium hover:bg-secondary-hover disabled:opacity-50">
          {busy ? "Loading…" : error ? "Try again" : "Load more"}
        </button>
      )}
    </Dialog>
  );
}
