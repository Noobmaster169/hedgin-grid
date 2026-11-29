import type { Alerts } from "./alerts.js";
import type { Engine } from "./engine.js";
import type { GridState } from "./grid.js";
import type { Store, StoredGrid } from "./store/store.js";

/** What the manager lends the repairs: its store, its grids and its log and alert paths. */
export interface RepairHost {
  store: Store;
  accountId: number;
  /** A grid this process runs already has this row. */
  runs(id: number): boolean;
  /** An engine for a stored row, not yet among the manager's grids; `adopt` makes it one of them. */
  open(row: StoredGrid): { engine: Engine; adopt(): void };
  event(g: { id: number | null; symbol: string }, kind: string, message: string): void;
  raise(kind: Parameters<Alerts["raise"]>[0], message: string, g: { id: number | null }): void;
  print(line: string): void;
}

const FOLLOWED: readonly (GridState["status"] | undefined)[] = ["starting", "running"];
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * The market has a live row no engine here owns: a Start whose create committed but whose reply was lost.
 * It is halted (its orders cancelled) through an engine of its own, then stopped so the market is free.
 */
export async function clearOrphan(h: RepairHost, sym: string): Promise<{ error: string }> {
  const running = { error: `a grid is already running on ${sym}; stop it first` };
  const [row] = (await h.store.loadGrids(h.accountId, ["starting", "running"])).filter((r) => r.state.config.symbol === sym);
  if (!row || row.state.status !== "starting" || h.runs(row.id)) return running;
  const g = h.open(row);
  await g.engine.resume();
  if (g.engine.state().grid?.status === "halted") await g.engine.stop().catch((e) => h.print(`${new Date().toISOString()} [error] ${sym} #${row.id}: could not stop the unfinished start: ${msg(e)}`));
  const status = g.engine.state().grid?.status;
  if (status === "stopped") return { error: `a previous start on ${sym} did not finish and was cancelled; press Start again` };
  if (status === "halted" || status === "starting") {
    // kept as a halted grid: it holds its market until its Stop clears it
    g.adopt();
    return { error: `a previous start on ${sym} did not finish and could not be cancelled yet; clear the halted ${sym} grid` };
  }
  // its engine could not even take the row up: nothing here holds the market, and the next Start tries again
  return { error: `a previous start on ${sym} did not finish and could not be cancelled yet; press Start again` };
}

/**
 * One grid per market: of several rows stored for one market, the starting or running one (else the newest)
 * is kept; each other is stored as stopped without touching the market, so the kept grid's orders stay.
 */
export async function closeExtras(h: RepairHost, rows: StoredGrid[]): Promise<StoredGrid[]> {
  const keep = new Map<string, StoredGrid>();
  const rank = (r: StoredGrid) => [FOLLOWED.includes(r.state.status) ? 1 : 0, r.id];
  for (const r of rows) {
    const k = keep.get(r.state.config.symbol);
    const [a, b] = [rank(r), k && rank(k)];
    if (!b || a[0]! > b[0]! || (a[0] === b[0] && a[1]! > b[1]!)) keep.set(r.state.config.symbol, r);
  }
  for (const r of rows) {
    const k = keep.get(r.state.config.symbol)!;
    if (k === r) continue;
    const g = { id: r.id, symbol: k.state.config.symbol };
    try {
      await h.store.saveGrid(r.id, { ...r.state, status: "stopped", stoppedBy: "user" }, r.sync);
      const text = `two grids were stored for ${g.symbol}: #${r.id} was closed without touching the market; #${k.id} continues`;
      h.event(g, "stop", text);
      h.raise("duplicate-grid", text, g);
    } catch (e) {
      h.event(g, "error", `could not close #${r.id}, a second grid stored for ${g.symbol} (left out; tried again at the next start): ${msg(e)}`);
      h.raise("duplicate-grid", `two grids were stored for ${g.symbol}: #${r.id} could not be closed and is left out; closing it is retried at the next start (#${k.id} continues): ${msg(e)}`, g);
    }
  }
  return rows.filter((r) => keep.get(r.state.config.symbol) === r);
}
