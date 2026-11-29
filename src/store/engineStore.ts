import type { GridState } from "../grid.js";
import type { Store, SyncMarks } from "./store.js";

/** The statuses `load` picks a grid up in: the ones the engine must pick up again after a restart. */
const RESUMED: GridState["status"][] = ["starting", "running", "halted"];

/**
 * The single engine's `save` and `load` on a store. The engine's saves carry no grid id: a grid is told
 * apart by its `startedAt`. A save of a grid this adapter has not stored yet creates its row; any other save
 * updates the row it already has. The current grid is the one last saved or loaded; none while a new
 * grid's create is on its way or after it failed.
 */
export function engineStore(store: Pick<Store, "createGrid" | "saveGrid" | "listGrids">, accountId: number) {
  /** The rows of the grids this adapter stored or loaded, by `startedAt`. */
  const known = new Map<number, number>();
  let current: number | null = null;
  return {
    /** The current grid's id; null before its first save or load, and after a failed create. */
    gridId: (): number | null => current,
    save: async (state: GridState, sync: SyncMarks): Promise<void> => {
      const id = known.get(state.startedAt);
      if (id !== undefined) {
        // also the earlier grid, when the engine put it back after a failed Start
        current = id;
        return store.saveGrid(id, state, sync);
      }
      // a new grid: the earlier one is not current any more, even if the create fails (a failed Start's
      // log lines must not be written as the earlier grid's events)
      current = null;
      const created = await store.createGrid(accountId, state, sync);
      known.set(state.startedAt, created);
      current = created;
    },
    /**
     * The account's newest grid when it is starting, running or halted; null otherwise. Only the newest: an
     * older grid was ended before a newer one started.
     */
    load: async (): Promise<{ state: GridState; sync: SyncMarks } | null> => {
      const [g] = await store.listGrids(accountId, { limit: 1 });
      if (!g || !RESUMED.includes(g.state.status)) return null;
      known.set(g.state.startedAt, g.id);
      current = g.id;
      return { state: g.state, sync: g.sync };
    },
  };
}
