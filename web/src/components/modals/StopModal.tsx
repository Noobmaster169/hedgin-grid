import { useState } from "react";
import { type BotState, type CloseResult, api, lotsToBase } from "../../lib/api";
import { Dialog } from "../Dialog";
import { CloseChoice, closeOutcome } from "./CloseChoice";

/** Stop (or clear a halted grid) with the CEX choice. `halted` changes the wording, and closes the whole position after an outside change. */
export function StopModal({ open, onClose, state, mark, onDone, halted = false }: { open: boolean; onClose(): void; state: BotState; mark: number | undefined; onDone(): void; halted?: boolean }) {
  const g = state.grid!;
  const [close, setClose] = useState(true);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ closed?: CloseResult; error?: string } | null>(null);
  const whole = g.haltKind === "position";
  const pos = state.view.positionLots;
  const partLots = pos === null ? null : whole ? pos : pos - g.basePositionLots;
  const partBase = partLots === null ? null : lotsToBase(partLots, g.market);
  const outcome = result?.error ? { text: result.error, bad: true } : closeOutcome(result?.closed);
  const finish = () => {
    setResult(null);
    setBusy(false);
    onClose();
  };
  const go = async () => {
    setBusy(true);
    try {
      const r = await api.stop(close);
      onDone();
      if (r.closed) setResult({ closed: r.closed });
      else finish();
    } catch (e) {
      setResult({ error: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open={open} onClose={finish} title={halted ? "Clear the halted grid" : "Stop grid"}>
      {halted && (
        <p className="mb-3 rounded-xl border border-danger/40 bg-danger-soft p-3 text-[12px] text-danger">
          <span className="font-semibold">Halted: </span>
          {g.haltReason}
        </p>
      )}
      <p className="mb-3 text-[12px] text-muted">Every order on {g.config.symbol} is cancelled first. Then:</p>
      {!result ? (
        <>
          <CloseChoice close={close} setClose={setClose} partBase={partBase} mark={mark} symbol={g.config.symbol} whole={whole} />
          {whole && <p className="mt-2 text-[12px] text-warning">The position changed outside the grid, so the grid's own part can't be told apart: closing closes all of it.</p>}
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
