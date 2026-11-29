import type { AccountReader } from "./account.js";
import type { Alert, Alerts } from "./alerts.js";
import { type GridPnl, type GridState, gridPnl } from "./grid.js";
import type { LiveHub, LiveState } from "./live.js";
import type { GridManager, GridView } from "./manager.js";
import { type GridMargin, accountMargin } from "./margin.js";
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
  account: { vault: string; trader: string; collateralUsd: number | null; allocatedUsd: number; freeUsd: number | null; initialMarginUsd: number; at: number | null };
  /** Every live and halted grid, oldest first. */
  grids: LiveGrid[];
  alerts: Alert[];
  live: LiveState;
  bookCheckSeconds: number;
  maxGrids: number;
}

/** Everything the API reads and acts through: `main` and the dev server build it from the same parts. */
export interface ApiSources {
  manager: Pick<GridManager, "live" | "allocated" | "start" | "stop" | "closePosition">;
  store: Pick<Store, "listGridSummaries" | "getGrid" | "fillsPage" | "events" | "pnlSnapshots">;
  accountId: number;
  account: Pick<AccountReader, "last" | "lastAt">;
  hub: Pick<LiveHub, "live" | "changed">;
  alerts: Pick<Alerts, "list" | "dismiss">;
  vault: string;
  trader: string;
  bookCheckSeconds: number;
  maxGrids: number;
  now?(): number;
}

const liveGrid = (g: GridView): LiveGrid => ({ id: g.id, grid: full(g.state), pnl: g.pnl, margin: g.margin, view: g.view, log: g.log, ...(g.note ? { note: g.note } : {}) });
/** In the push: the newest fills only. */
const pushed = (g: GridView): LiveGrid => {
  const x = liveGrid(g);
  return { ...x, grid: { ...x.grid, fills: x.grid.fills.slice(-PUSH_FILLS) } };
};
/** A row of `GET /api/grids`. */
export interface GridRow { id: number; grid: GridSummaryState; stoppedAt: number | null; pnl: GridPnl | null; margin?: GridMargin | null; view?: GridView["view"] }

/** The alerts as of now: conditions from the grids and the stream, plus the open events. */
export function alertList(src: ApiSources, views: GridView[] = src.manager.live()): Alert[] {
  const live = src.hub.live();
  const grids = views.map((g) => ({ id: g.id, symbol: g.state.config.symbol, status: g.state.status, haltReason: g.state.haltReason, resumeFailed: g.resumeFailed }));
  return src.alerts.list({ grids, stream: live.stream, streamSince: live.streamSince, now: (src.now ?? Date.now)() });
}

/** The full state push. Every margin figure comes from `margin.ts`: the grids' own and the account's totals. */
export function botState(src: ApiSources): BotState {
  const views = src.manager.live();
  const grids = views.map(pushed);
  const collateralUsd = src.account.last()?.collateralUsd ?? null;
  const allocatedUsd = src.manager.allocated();
  const totals = accountMargin({ collateralUsd, allocatedUsd, margins: grids.map((g) => g.margin) });
  return {
    account: { vault: src.vault, trader: src.trader, collateralUsd, allocatedUsd, freeUsd: totals.freeUsd, initialMarginUsd: totals.initialMarginUsd, at: src.account.lastAt() },
    grids,
    alerts: alertList(src, views),
    live: src.hub.live(),
    bookCheckSeconds: src.bookCheckSeconds,
    maxGrids: src.maxGrids,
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
