import { useState } from "react";
import { type Alert, api } from "../lib/api";
import { time } from "../lib/format";

/**
 * Red bar under the header, one line per alert, most urgent first (the bot orders them). An alert about a grid
 * starts with its market, which selects it; a halt links to its details; events the operator has seen can be
 * dismissed. Renders nothing when all is well. `symbolOf`: a grid's market, if the page knows the grid.
 */
export function AlertBar({ alerts, symbolOf, onSelect, onHaltDetails }: { alerts: Alert[]; symbolOf(gridId: number): string | null; onSelect(symbol: string): void; onHaltDetails(symbol: string): void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (!alerts.length) return null;
  const dismiss = async (id: string) => {
    setBusy(id);
    setError(null);
    try {
      await api.dismissAlert(id);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };
  return (
    <div role="alert" aria-live="assertive" className="border-b border-danger/40 bg-danger-soft">
      <ul>
        {alerts.map((a) => {
          const sym = a.gridId === null ? null : symbolOf(a.gridId);
          return (
          <li key={a.id} className="flex items-start gap-3 border-b border-danger/20 px-4 py-1.5 text-[12px] last:border-b-0">
            <span className="mt-1 size-2 shrink-0 rounded-full bg-danger" aria-hidden />
            <span className="min-w-0 flex-1 text-danger">
              {sym && (
                <button type="button" onClick={() => onSelect(sym)} title={`Show the ${sym} grid`} className="mr-2 rounded bg-danger/15 px-1.5 font-semibold underline-offset-2 hover:underline">
                  {sym}
                </button>
              )}
              {a.message}
              {a.at !== null && <span className="ml-2 text-faint">{time(a.at)}</span>}
            </span>
            {a.kind === "halt" && sym && (
              <button type="button" onClick={() => onHaltDetails(sym)} className="shrink-0 rounded px-2 py-0.5 font-medium text-danger underline-offset-2 hover:underline">
                Details
              </button>
            )}
            {a.dismissible && (
              <button type="button" disabled={busy === a.id} onClick={() => void dismiss(a.id)} className="shrink-0 rounded px-2 py-0.5 text-muted hover:bg-secondary hover:text-foreground disabled:opacity-50">
                {busy === a.id ? "Dismissing…" : "Dismiss"}
              </button>
            )}
          </li>
          );
        })}
      </ul>
      {error && <p className="px-4 pb-1.5 text-[12px] text-danger">Could not dismiss: {error}</p>}
    </div>
  );
}
