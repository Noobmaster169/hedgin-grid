import { useState } from "react";
import { closePlan } from "../../../../src/closePlan.js";
import { haltedPosition } from "../../../../src/grid.js";
import type { TraderView } from "../../hooks/useTraderView";
import { type CloseResult, type LiveGrid, api } from "../../lib/api";
import { Dialog } from "../Dialog";
import { CloseChoice, closeOutcome } from "./CloseChoice";

/**
 * Stop (or clear a halted grid) with the CEX choice. `halted` changes the wording, and closes the whole position
 * after an outside change. For a grid the bot could not load (`failed`), Stop first loads it again.
 */
export function StopModal({ open, onClose, grid, mark, onDone, traderView, halted = false, failed = false }: { open: boolean; onClose(): void; grid: LiveGrid; mark: number | undefined; onDone(): void; traderView: TraderView | null; halted?: boolean; failed?: boolean }) {
  const g = grid.grid;
  const [close, setClose] = useState(true);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ closed?: CloseResult; error?: string } | null>(null);
  const whole = g.haltKind === "position";
  // decided from the grid's status, not from which modal was opened: the bot decides the same way
  const isHalted = g.status === "halted";
  // a halted grid's book check reads no position, so its last read can be old: prefer Phoenix's live view then
  const live = traderView ? Math.round((traderView.position?.size ?? 0) * 10 ** g.market.baseLotsDecimals) : null;
  const pos = isHalted && live !== null ? live : (grid.view.positionLots ?? live);
  // a halted grid's part is known only while the position is what it was when it halted (the bot's rule, src/engine.ts stopNow)
  const plan = pos === null ? null : closePlan(pos, whole ? null : g.basePositionLots, isHalted && !whole ? haltedPosition(g) : undefined);
  const outcome = result?.error ? { text: result.error, bad: true } : closeOutcome(result?.closed, g.market, g.config.symbol);
  const finish = () => {
    setResult(null);
    setBusy(false);
    onClose();
  };
  const go = async () => {
    setBusy(true);
    try {
      const r = await api.stop(grid.id, close);
      onDone();
      if (r.closed) setResult({ closed: r.closed });
      else if (close) setResult({ error: "The grid was already stopped, so nothing was closed." });
      else finish();
    } catch (e) {
      setResult({ error: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open={open} onClose={finish} title={halted ? "Clear the halted grid" : failed ? "Load the grid again and stop it" : "Stop grid"}>
      {halted && (
        <p className="mb-3 rounded-xl border border-danger/40 bg-danger-soft p-3 text-[12px] text-danger">
          <span className="font-semibold">Halted: </span>
          {g.haltReason}
        </p>
      )}
      {failed && <p className="mb-3 text-[12px] text-muted">The bot reads grid #{grid.id} from the database again. If it loads, it is stopped as usual; if not, nothing is changed and Close position on the panel is the way out.</p>}
      <p className="mb-3 text-[12px] text-muted">Every order on {g.config.symbol} is cancelled first. Then:</p>
      {!result ? (
        <>
          <CloseChoice close={close} setClose={setClose} plan={plan} market={g.market} mark={mark} symbol={g.config.symbol} whole={whole} />
          {whole && <p className="mt-2 text-[12px] text-warning">The position changed outside the grid, so the grid's own part can't be told apart: closing closes all of it, including any position you held before the grid.</p>}
          <div className="mt-4 flex justify-end gap-2">
            <button type="button" onClick={finish} className="rounded-lg bg-secondary px-4 py-2 hover:bg-secondary-hover">
              Cancel
            </button>
            <button type="button" onClick={go} disabled={busy} className="rounded-lg bg-danger px-4 py-2 font-semibold text-black disabled:opacity-50">
              {busy ? "Working…" : halted ? "Cancel orders and clear" : "Stop grid"}
            </button>
          </div>
        </>
      ) : (
        <>
          <p className={`rounded-xl border p-3 ${outcome?.bad ? "border-danger/40 text-danger" : "border-border"}`}>{outcome?.text}</p>
          <div className="mt-4 flex justify-end">
            <button type="button" onClick={finish} className="rounded-lg bg-secondary px-4 py-2 hover:bg-secondary-hover">
              Done
            </button>
          </div>
        </>
      )}
    </Dialog>
  );
}
