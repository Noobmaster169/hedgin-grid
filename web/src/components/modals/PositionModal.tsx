import { useState } from "react";
import type { TraderView } from "../../hooks/useTraderView";
import { type CloseResult, api } from "../../lib/api";
import { amount, price, usd } from "../../lib/format";
import { PHOENIX_LIQ_LABEL } from "../../lib/wording";
import { Dialog } from "../Dialog";
import { closeOutcome } from "./CloseChoice";

/** The vault's position on a market, with a CEX-style whole-position close (not while a grid runs there). */
export function PositionModal({ open, onClose, symbol, view, gridRunning, decimals, baseLotsDecimals, mark, onDone }: { open: boolean; onClose(): void; symbol: string; view: TraderView | null; gridRunning: boolean; decimals: number; baseLotsDecimals: number; mark: number | undefined; onDone(): void }) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ closed?: CloseResult; error?: string } | null>(null);
  const p = view?.position ?? null;
  const done = () => {
    setConfirming(false);
    setResult(null);
    onClose();
  };
  const go = async () => {
    setBusy(true);
    try {
      setResult({ closed: await api.closePosition(symbol) });
      onDone();
    } catch (e) {
      setResult({ error: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
      setConfirming(false);
    }
  };
  const outcome = result?.error ? { text: result.error, bad: true } : closeOutcome(result?.closed, { baseLotsDecimals }, symbol);
  const rows: [string, string, string?][] = p
    ? [
        ["Size", `${amount(p.size, mark, { signed: true })} ${symbol}`, p.size > 0 ? "text-up" : "text-down"],
        ["Value", usd(Math.abs(p.value))],
        ["Entry", price(p.entry, decimals)],
        ["Mark", price(mark, decimals)],
        ["Unrealised P&L", usd(p.pnl), p.pnl >= 0 ? "text-up" : "text-down"],
        [PHOENIX_LIQ_LABEL, p.liq === null ? "none" : price(p.liq, decimals), "text-warning"],
        ["Funding paid / received", usd(p.funding)],
      ]
    : [];
  return (
    <Dialog open={open} onClose={done} title={`Position · ${symbol}`}>
      {!view ? (
        <p className="text-muted">Loading from Phoenix…</p>
      ) : !p ? (
        <p className="text-muted">No open position on {symbol}.</p>
      ) : (
        <dl className="num grid grid-cols-2 gap-y-2 text-[12px]">
          {rows.map(([k, v, tone]) => (
            <div key={k} className="contents">
              <dt className="text-muted">{k}</dt>
              <dd className={`text-right ${tone ?? ""}`}>{v}</dd>
            </div>
          ))}
        </dl>
      )}
      {view && <p className="mt-3 text-[11px] text-faint">Collateral {usd(view.collateral)} · equity {usd(view.equity)} · from Phoenix, refreshed every 10 s</p>}
      {outcome && <p className={`mt-3 rounded-xl border p-3 ${outcome.bad ? "border-danger/40 text-danger" : "border-border"}`}>{outcome.text}</p>}
      {p && !result && (
        <div className="mt-4">
          {gridRunning ? (
            <p className="text-[12px] text-muted">Stop the grid first: closing while it runs would make it halt.</p>
          ) : confirming ? (
            <div className="rounded-xl border border-danger/40 p-3">
              <p className="mb-3 text-[12px]">
                Close the whole {symbol} position at market? Reduce-only, at most 0.5 % through the book. Any orders on {symbol} are cancelled first.
              </p>
              <div className="flex justify-end gap-2">
                <button type="button" onClick={() => setConfirming(false)} className="rounded-lg bg-secondary px-4 py-2 hover:bg-secondary-hover">
                  Cancel
                </button>
                <button type="button" onClick={go} disabled={busy} className="rounded-lg bg-danger px-4 py-2 font-semibold text-black disabled:opacity-50">
                  {busy ? "Closing…" : "Close position"}
                </button>
              </div>
            </div>
          ) : (
            <button type="button" onClick={() => setConfirming(true)} className="w-full rounded-lg border border-danger/60 py-2 font-semibold text-danger hover:bg-danger-soft">
              Close position
            </button>
          )}
        </div>
      )}
    </Dialog>
  );
}
