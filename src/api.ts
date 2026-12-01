import type { AccountReader } from "./account.js";
import type { Alert, Alerts } from "./alerts.js";
import { type GridPnl, type GridState, gridPnl } from "./grid.js";
import type { LiveHub, LiveState } from "./live.js";
import type { GridManager, GridView } from "./manager.js";
import type { GridMargin } from "./margin.js";
import type { ServerDeps } from "./server.js";
import { type GridSummaryState, type Store, summaryOf } from "./store/store.js";

/** Rows per page of the paged lists (grids, fills, events). */
export const PAGE = 100;
/** P&L snapshots one request returns, newest first. */
export const PNL_POINTS = 1_000;
/** Fills each grid of the state push carries (chart markers, the fills strip); the rest are paged. */
export const PUSH_FILLS = 100;

/** A grid as the API shows it in full: everything but its applied seqs (the store's dedupe keys). */
export type GridJson = Omit<GridState, "appliedSeqs">;
const full = (s: GridState): GridJson => {
  const { appliedSeqs: _, ...rest } = s;
  return rest;
};

/** A live or halted grid in the state push: the manager's `GridView` with `state` named `grid`. */
export interface LiveGrid { id: number; grid: GridJson; pnl: GridPnl | null; margin: GridMargin | null; view: GridView["view"]; log: GridView["log"]; note?: GridView["note"] }

/** What `/api/state` and every server-sent event carry. */
export interface BotState {
  /**
   * The account's totals (`accountMargin`, the manager's: Start checks against the same): `freeUsd` and `equityUsd`
   * null before the first account read, and while a position outside the grids cannot be priced. `allocatedUsd` is
   * the grids' budgets left (halted ones' included) plus `outsideMarginUsd`, the initial margin of the positions on
   * markets with no grid; `freeUsd` the equity none of them holds. `outside`: those positions (`priced`: false when
   * Phoenix's mark for it could not be read). `equityUsd`, `cancelMarginUsd` and `maintenanceMarginUsd` are the
   * bot's estimates, beside Phoenix's own figures.
   */
  account: { vault: string; trader: string; collateralUsd: number | null; allocatedUsd: number; freeUsd: number | null; initialMarginUsd: number; equityUsd: number | null; cancelMarginUsd: number; maintenanceMarginUsd: number; outsideMarginUsd: number; outside: { symbol: string; lots: number; priced: boolean }[]; at: number | null };
  /** Every live and halted grid, oldest first. */
  grids: LiveGrid[];
  alerts: Alert[];
  live: LiveState;
  bookCheckSeconds: number;
  maxGrids: number;
  /** A long or short grid's opening order fills at most this many ticks past the best price. */
  openMaxTicks: number;
}

/** Everything the API reads and acts through: `main` and the dev server build it from the same parts. */
export interface ApiSources {
  manager: Pick<GridManager, "live" | "allocated" | "accountTotals" | "start" | "stop" | "closePosition"> & Partial<Pick<GridManager, "pushFailed" | "guardAlerts">>;
  store: Pick<Store, "listGridSummaries" | "getGrid" | "fillsPage" | "events" | "pnlSnapshots">;
  accountId: number;
  account: Pick<AccountReader, "last" | "lastAt">;
  hub: Pick<LiveHub, "live" | "changed">;
  alerts: Pick<Alerts, "list" | "dismiss">;
  vault: string;
  trader: string;
  bookCheckSeconds: number;
  maxGrids: number;
  /** config.json's openMaxTicks; default 3. */
  openMaxTicks?: number;
  now?(): number;
}

const liveGrid = (g: GridView): LiveGrid => ({ id: g.id, grid: full(g.state), pnl: g.pnl, margin: g.margin, view: g.view, log: g.log, ...(g.note ? { note: g.note } : {}) });
/** In the push: the newest fills only. */
const pushed = (g: GridView): LiveGrid => {
  const x = liveGrid(g);
  return { ...x, grid: { ...x.grid, fills: x.grid.fills.slice(-PUSH_FILLS) } };
};
const EMPTY_VIEW: GridView["view"] = { midTicks: null, positionLots: null, collateralUsd: null, at: null };
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
/**
 * A grid whose push entry could not be built (its stored state is malformed): its config, status and market,
 * no numbers, flagged `view-error`; the collections the page walks are empty. Null when not even its status and
 * config can be read.
 */
function minimal(g: GridView): LiveGrid | null {
  const s = g.state as Partial<GridState> | null | undefined;
  if (!s || typeof s.status !== "string" || typeof s.config !== "object" || s.config === null) return null;
  const grid = { config: s.config, status: s.status, market: s.market, resting: {}, fills: [], levelTicks: [] } as unknown as GridJson;
  return { id: g.id, grid, pnl: null, margin: null, view: EMPTY_VIEW, log: [], note: "view-error" };
}

/** Each grid's entry is built on its own: one that throws is shown as `minimal` (or left out), its error logged once. */
function pushedAll(src: ApiSources, views: GridView[]): LiveGrid[] {
  return views.flatMap((g) => {
    try {
      return [pushed(g)];
    } catch (e) {
      src.manager.pushFailed?.(g.id, msg(e));
      const m = minimal(g);
      return m ? [m] : [];
    }
  });
}

/** A row of `GET /api/grids`. */
export interface GridRow { id: number; grid: GridSummaryState; stoppedAt: number | null; pnl: GridPnl | null; margin?: GridMargin | null; view?: GridView["view"] }

/** The alerts as of now: conditions from the grids and the stream, plus the open events. */
export function alertList(src: ApiSources, views: GridView[] = src.manager.live()): Alert[] {
  const live = src.hub.live();
  // a grid whose stored state can't be read is left out of the conditions (its entry says why)
  const grids = views.flatMap((g) => (g.state?.config && typeof g.state.status === "string" ? [{ id: g.id, symbol: g.state.config.symbol, status: g.state.status, haltReason: g.state.haltReason ?? null, resumeFailed: g.resumeFailed, marginLowHalt: g.marginLowHalt === true }] : []));
  return src.alerts.list({ grids, guard: src.manager.guardAlerts?.() ?? [], stream: live.stream, streamSince: live.streamSince, now: (src.now ?? Date.now)(), bookCheckSeconds: src.bookCheckSeconds });
}

/** The full state push. Every margin figure comes from `margin.ts`: the grids' own and the account's totals. */
export function botState(src: ApiSources): BotState {
  const views = src.manager.live();
  const grids = pushedAll(src, views);
  const collateralUsd = src.account.last()?.collateralUsd ?? null;
  // the manager's own numbers (Start checks against the same); before the first read only what doesn't depend on it is shown
  const { margin: t, read, outside } = src.manager.accountTotals();
  // a position outside the grids with no price: its gain or loss is in neither, so neither is known
  const known = read && collateralUsd !== null && t.outsideUnpriced.length === 0;
  return {
    account: { vault: src.vault, trader: src.trader, collateralUsd, allocatedUsd: t.allocatedUsd, freeUsd: known ? t.freeUsd : null, initialMarginUsd: t.initialMarginUsd, equityUsd: known ? t.equityUsd : null, cancelMarginUsd: t.cancelMarginUsd, maintenanceMarginUsd: t.maintenanceMarginUsd, outsideMarginUsd: t.outsideMarginUsd, outside, at: src.account.lastAt() },
    grids,
    alerts: alertList(src, views),
    live: src.hub.live(),
    bookCheckSeconds: src.bookCheckSeconds,
    maxGrids: src.maxGrids,
    openMaxTicks: src.openMaxTicks ?? 3,
  };
}

/** The grid routes' answers. null = no grid of this account has that id (the server answers 404). */
export function apiDeps(src: ApiSources): Pick<ServerDeps, "state" | "grids" | "grid" | "fills" | "events" | "pnl" | "start" | "stop" | "closePosition" | "dismissAlert"> {
  const { manager, store, accountId } = src;
  const mine = async (id: number) => {
    const row = await store.getGrid(id);
    return row && row.accountId === accountId ? row : null;
  };
  const liveOf = (id: number) => manager.live().find((g) => g.id === id) ?? null;
  return {
    state: async () => botState(src),
    grids: async (q): Promise<GridRow[]> => {
      const liveRow = (g: GridView, stoppedAt: number | null): GridRow => ({ id: g.id, grid: summaryOf(g.state), stoppedAt, pnl: g.pnl, margin: g.margin, view: g.view });
      if (q.live) return manager.live().map((g) => liveRow(g, null));
      const live = new Map(manager.live().map((g) => [g.id, g]));
      // summaries only: a page of history never reads fills, orders or seqs
      const rows = await store.listGridSummaries(accountId, { limit: PAGE, ...(q.before !== undefined ? { before: q.before } : {}) });
      return rows.map((r) => {
        const g = live.get(r.id);
        // a stopped grid's P&L needs no price when flat; its inventory floats at 0 without one
        return g ? liveRow(g, r.stoppedAt) : { id: r.id, grid: r.state, stoppedAt: r.stoppedAt, pnl: gridPnl(r.state, null) };
      });
    },
    grid: async (id) => {
      const g = liveOf(id);
      if (g) return { ...liveGrid(g), stoppedAt: null };
      const r = await mine(id);
      return r && { id: r.id, grid: full(r.state), stoppedAt: r.stoppedAt, pnl: gridPnl(r.state, null) };
    },
    fills: async (id, before) => ((await mine(id)) ? store.fillsPage(id, { limit: PAGE, ...(before !== undefined ? { before } : {}) }) : null),
    events: async (id, before) => ((await mine(id)) ? store.events(id, { limit: PAGE, ...(before !== undefined ? { before } : {}) }) : null),
    pnl: async (id) => ((await mine(id)) ? store.pnlSnapshots(id, { limit: PNL_POINTS }) : null),
    start: (cfg) => manager.start(cfg),
    stop: async (id, { close }) => {
      const r = await manager.stop(id, { close });
      return "status" in r ? { status: r.status, body: { error: r.error } } : { status: 200, body: r };
    },
    closePosition: async (symbol) => {
      const r = await manager.closePosition(symbol);
      return "status" in r ? { status: r.status, body: { error: r.error } } : "error" in r ? { status: 502, body: r } : { status: 200, body: r };
    },
    dismissAlert: async (id) => {
      const ok = await src.alerts.dismiss(id);
      if (ok) src.hub.changed();
      return ok;
    },
  };
}
