import type { FillRecord, GridPnl, GridState } from "../grid.js";
import type { PerpMarket } from "../phoenix/types.js";
import {
  type AlertRow, type EventRow, type FundingRow, type GridSummary, type OrderTxRow, type Page, type Store, type StoredGrid, type SyncMarks, type UsageRow,
  fillAmounts, fillKey, frozenMarket, KEEP_FILLS, KEEP_SEQS, keptResting, LIVE_STATUSES, LiveGridExists, summaryOf,
} from "./store.js";

interface GridRow { id: number; accountId: number; state: GridState; sync: SyncMarks; stoppedAt: number | null }
interface FillRow { id: number; gridId: number; seq: string; record: FillRecord; quoteUsd: number; feeUsd: number }

const copy = <T>(v: T): T => structuredClone(v);

/** The store in memory, for tests and the dev server: the same behaviour as `PgStore`, lost on exit. */
export class MemoryStore implements Store {
  private ids = 0;
  private accounts: { id: number; vault: string; trader: string; signer: string }[] = [];
  private markets = new Map<string, PerpMarket>();
  private grids = new Map<number, GridRow>();
  private fillRows: FillRow[] = [];
  private eventRows: EventRow[] = [];
  private txs: OrderTxRow[] = [];
  private alerts: (AlertRow & { dismissedAt: number | null })[] = [];
  private funding: (FundingRow & { accountId: number })[] = [];
  private snapshots: { gridId: number; at: number; markTicks: number; pnl: GridPnl }[] = [];
  private usage: UsageRow[] = [];

  private nextId(): number {
    return ++this.ids;
  }

  async ensureAccount(a: { vault: string; trader: string; signer: string }): Promise<number> {
    const found = this.accounts.find((x) => x.vault === a.vault);
    if (found) {
      Object.assign(found, { trader: a.trader, signer: a.signer });
      return found.id;
    }
    const id = this.nextId();
    this.accounts.push({ id, ...a });
    return id;
  }

  async upsertMarkets(markets: PerpMarket[]): Promise<void> {
    for (const m of markets) this.markets.set(m.symbol, copy(m));
  }

  async createGrid(accountId: number, state: GridState, sync: SyncMarks): Promise<number> {
    if (!this.markets.has(state.config.symbol)) throw new Error(`unknown market ${state.config.symbol}`);
    this.refuseSecondLive(accountId, state, null);
    const id = this.nextId();
    this.grids.set(id, { id, accountId, state: this.kept(state), sync: copy(sync), stoppedAt: state.status === "stopped" ? Date.now() : null });
    this.addFills(id, state);
    return id;
  }

  async saveGrid(id: number, state: GridState, sync: SyncMarks): Promise<void> {
    const row = this.grids.get(id);
    if (!row) throw new Error(`no grid ${id}`);
    this.refuseSecondLive(row.accountId, state, id);
    row.state = this.kept(state);
    row.sync = copy(sync);
    if (state.status === "stopped" && row.stoppedAt === null) row.stoppedAt = Date.now();
    this.addFills(id, state);
  }

  async loadGrids(accountId: number, statuses: GridState["status"][]): Promise<StoredGrid[]> {
    return [...this.grids.values()].filter((g) => g.accountId === accountId && statuses.includes(g.state.status)).map((g) => this.stored(g));
  }

  async getGrid(id: number): Promise<StoredGrid | null> {
    const g = this.grids.get(id);
    return g ? this.stored(g) : null;
  }

  async listGrids(accountId: number, opts: { live?: boolean; limit: number; before?: number }): Promise<StoredGrid[]> {
    return this.listed(accountId, opts).map((g) => this.stored(g));
  }

  async listGridSummaries(accountId: number, opts: { live?: boolean; limit: number; before?: number }): Promise<GridSummary[]> {
    return this.listed(accountId, opts).map((g) => ({ id: g.id, accountId: g.accountId, state: summaryOf(copy(g.state)), stoppedAt: g.stoppedAt }));
  }

  private listed(accountId: number, opts: { live?: boolean; limit: number; before?: number }): GridRow[] {
    return [...this.grids.values()]
      .filter((g) => g.accountId === accountId && (opts.before === undefined || g.id < opts.before))
      .filter((g) => opts.live === undefined || LIVE_STATUSES.includes(g.state.status) === opts.live)
      .reverse()
      .slice(0, opts.limit);
  }

  async fills(gridId: number, opts: Page): Promise<FillRecord[]> {
    return (await this.fillsPage(gridId, opts)).rows;
  }

  async fillsPage(gridId: number, opts: Page): Promise<{ rows: FillRecord[]; next: number | null }> {
    const rows = this.newestFirst(this.fillRows.filter((f) => f.gridId === gridId), opts.before).slice(0, opts.limit + 1);
    const page = rows.slice(0, opts.limit);
    return { rows: page.map((f) => copy(f.record)), next: rows.length > opts.limit ? page[page.length - 1]!.id : null };
  }

  async fillTotals(gridId: number): Promise<{ quoteUsd: number; feeUsd: number }> {
    const mine = this.fillRows.filter((f) => f.gridId === gridId);
    return { quoteUsd: mine.reduce((s, f) => s + f.quoteUsd, 0), feeUsd: mine.reduce((s, f) => s + f.feeUsd, 0) };
  }

  async addEvent(gridId: number, kind: string, message: string, at: number): Promise<void> {
    this.eventRows.push({ id: this.nextId(), gridId, kind, message, at });
  }

  async events(gridId: number, opts: Page): Promise<EventRow[]> {
    return this.newestFirst(this.eventRows.filter((e) => e.gridId === gridId), opts.before).slice(0, opts.limit).map(copy);
  }

  async orderTxSent(row: Omit<OrderTxRow, "id" | "status" | "slot" | "error" | "settledAt">): Promise<number> {
    if (this.txs.some((t) => t.signature === row.signature)) throw new Error(`transaction ${row.signature} is already recorded`);
    const id = this.nextId();
    this.txs.push({ ...copy(row), id, status: "sent", slot: null, error: null, settledAt: null });
    return id;
  }

  async orderTxSettled(signature: string, r: { status: "confirmed" | "failed" | "unknown"; slot?: number; error?: string; at: number }): Promise<void> {
    const tx = this.txs.find((t) => t.signature === signature);
    if (tx) Object.assign(tx, { status: r.status, slot: r.slot ?? null, error: r.error ?? null, settledAt: r.at });
  }

  async openOrderTxs(accountId: number): Promise<OrderTxRow[]> {
    return this.txs.filter((t) => (t.status === "sent" || t.status === "unknown") && this.grids.get(t.gridId)?.accountId === accountId).map(copy);
  }

  async addAlert(a: Omit<AlertRow, "id">): Promise<number> {
    const id = this.nextId();
    this.alerts.push({ ...a, id, dismissedAt: null });
    return id;
  }

  async dismissAlert(id: number, at: number): Promise<boolean> {
    const a = this.alerts.find((x) => x.id === id && x.dismissedAt === null);
    if (!a) return false;
    a.dismissedAt = at;
    return true;
  }

  async openAlerts(accountId: number): Promise<AlertRow[]> {
    return this.alerts.filter((a) => a.accountId === accountId && a.dismissedAt === null).map(({ dismissedAt: _, ...a }) => a);
  }

  async addFunding(accountId: number, rows: FundingRow[]): Promise<void> {
    for (const r of rows) {
      if (!this.markets.has(r.symbol)) throw new Error(`unknown market ${r.symbol}`);
      if (!this.funding.some((f) => f.accountId === accountId && f.symbol === r.symbol && f.at === r.at)) this.funding.push({ ...r, accountId });
    }
  }

  async fundingSum(accountId: number, symbol: string, fromMs: number, toMs: number | null): Promise<number> {
    return this.funding
      .filter((f) => f.accountId === accountId && f.symbol === symbol && f.at >= fromMs && (toMs === null || f.at < toMs))
      .reduce((s, f) => s + f.paymentUsd, 0);
  }

  async latestFundingAt(accountId: number): Promise<number | null> {
    const ats = this.funding.filter((f) => f.accountId === accountId).map((f) => f.at);
    return ats.length ? Math.max(...ats) : null;
  }

  async addPnlSnapshot(gridId: number, at: number, markTicks: number, p: GridPnl): Promise<void> {
    if (!this.snapshots.some((s) => s.gridId === gridId && s.at === at)) this.snapshots.push({ gridId, at, markTicks, pnl: copy(p) });
  }

  async pnlSnapshots(gridId: number, opts: { limit: number }): Promise<{ at: number; markTicks: number; pnl: GridPnl }[]> {
    return this.snapshots
      .filter((s) => s.gridId === gridId)
      .sort((a, b) => b.at - a.at)
      .slice(0, opts.limit)
      .map(({ at, markTicks, pnl }) => ({ at, markTicks, pnl: copy(pnl) }));
  }

  async addUsage(rows: UsageRow[]): Promise<void> {
    for (const r of rows) {
      const found = this.usage.find((u) => u.minute === r.minute && u.symbol === r.symbol && u.dimension === r.dimension && u.key === r.key);
      if (found) Object.assign(found, { calls: found.calls + r.calls, bytes: found.bytes + r.bytes, billableCalls: found.billableCalls + r.billableCalls });
      else this.usage.push({ ...r });
    }
  }

  async usageSince(sinceMs: number): Promise<UsageRow[]> {
    const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
    return this.usage
      .filter((u) => u.minute >= sinceMs)
      .sort((a, b) => a.minute - b.minute || cmp(a.symbol, b.symbol) || cmp(a.dimension, b.dimension) || cmp(a.key, b.key))
      .map((u) => ({ ...u }));
  }

  /** The state as the database keeps it: the frozen market, no orders once stopped or halted; fills live apart. */
  private kept(state: GridState): GridState {
    return { ...copy(state), config: stripped(copy(state.config)), market: frozenMarket(state.market), resting: copy(keptResting(state)), fills: [], appliedSeqs: [] };
  }

  private refuseSecondLive(accountId: number, state: GridState, self: number | null): void {
    if (!LIVE_STATUSES.includes(state.status)) return;
    for (const g of this.grids.values()) {
      if (g.id !== self && g.accountId === accountId && g.state.config.symbol === state.config.symbol && LIVE_STATUSES.includes(g.state.status)) {
        throw new LiveGridExists(state.config.symbol);
      }
    }
  }

  private addFills(gridId: number, state: GridState): void {
    const known = new Set(this.fillRows.filter((f) => f.gridId === gridId).map((f) => f.seq));
    const market = frozenMarket(state.market);
    state.fills.forEach((f, i) => {
      const seq = fillKey(f, i);
      if (known.has(seq)) return;
      known.add(seq);
      this.fillRows.push({ id: this.nextId(), gridId, seq, record: stripped({ ...copy(f), seq }), ...fillAmounts(market, f) });
    });
  }

  private newestFirst<T extends { id: number }>(rows: T[], before: number | undefined): T[] {
    return rows.filter((r) => before === undefined || r.id < before).sort((a, b) => b.id - a.id);
  }

  private stored(g: GridRow): StoredGrid {
    const fills = this.fillRows.filter((f) => f.gridId === g.id);
    const appliedSeqs = fills.filter((f) => f.record.via === undefined).map((f) => f.seq).slice(-KEEP_SEQS);
    const state = { ...copy(g.state), fills: fills.slice(-KEEP_FILLS).map((f) => copy(f.record)), appliedSeqs };
    return { id: g.id, accountId: g.accountId, state, sync: copy(g.sync), stoppedAt: g.stoppedAt };
  }
}

/** An object as it comes back from the database: absent fields left out, not undefined. */
function stripped<T extends object>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
}
