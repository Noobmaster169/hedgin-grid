import type { GridState } from "../grid.js";
import type { Store, SyncMarks } from "./store.js";

/** The statuses `load` picks a grid from: the ones the engine must pick up again after a restart. */
const RESUMED: GridState["status"][] = ["starting", "running", "halted"];

/**
 * The single engine's `save` and `load` on a store. The engine's saves carry no grid id: a save whose grid
 * started at another time than the current one (or when there is none) creates a grid row, any other save
 * updates the current one. The current grid is the last one created or loaded.
 */
export function engineStore(store: Pick<Store, "createGrid" | "saveGrid" | "listGrids">, accountId: number) {
  let current: { id: number; startedAt: number } | null = null;
  return {
    /** The current grid's id; null before its first save or load. */
    gridId: (): number | null => current?.id ?? null,
    save: async (state: GridState, sync: SyncMarks): Promise<void> => {
      if (current && current.startedAt === state.startedAt) return store.saveGrid(current.id, state, sync);
      const id = await store.createGrid(accountId, state, sync);
      current = { id, startedAt: state.startedAt };
    },
    /**
     * The account's newest grid when it is starting, running or halted; null otherwise. Only the newest: an
     * older halted grid was replaced by a Start (the engine has one grid) and is not picked up again.
     */
    load: async (): Promise<{ state: GridState; sync: SyncMarks } | null> => {
      const [g] = await store.listGrids(accountId, { limit: 1 });
      if (!g || !RESUMED.includes(g.state.status)) return null;
      current = { id: g.id, startedAt: g.state.startedAt };
      return { state: g.state, sync: g.sync };
    },
  };
}
