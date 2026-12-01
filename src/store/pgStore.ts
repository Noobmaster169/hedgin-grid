import type pg from "pg";
import type { FillRecord, GridPnl, GridState, MarketParams, Resting } from "../grid.js";
import type { PerpMarket } from "../phoenix/types.js";
import { type Db, withTx } from "./pg.js";
import {
  type AlertRow, type EventRow, type FundingRow, type GridSummary, type OrderTxRow, type Page, type Store, type StoredGrid, type SyncMarks, type UsageRow,
  fillAmounts, fillKey, frozenMarket, KEEP_FILLS, KEEP_SEQS, keptResting, LiveGridExists, summaryOf,
} from "./store.js";

/** A timestamptz column as epoch ms. */
const ms = (col: string) => `round(extract(epoch from ${col}) * 1000)::bigint`;
/** A parameter (epoch ms, or null) as a timestamptz. */
const ts = (param: string) => `to_timestamp(${param}::float8 / 1000)`;

type Q = Pick<pg.PoolClient, "query">;
/** What a store last saved of a grid, to write only the difference next time. */
interface Saved { resting: Record<number, Resting>; fillKeys: Set<string> }

/**
 * The store on Postgres. Each grid save is one transaction. It remembers what it last saved of each grid
 * to write only what changed; for a grid it has not saved yet it rewrites all of the grid's orders.
 */
export class PgStore implements Store {
  private saved = new Map<number, Saved>();

  constructor(private readonly db: Db) {}

  async ensureAccount(a: { vault: string; trader: string; signer: string }): Promise<number> {
    const { rows } = await this.db.pool.query(
      "insert into account (vault, trader, signer) values ($1, $2, $3) on conflict (vault) do update set trader = excluded.trader, signer = excluded.signer returning id",
      [a.vault, a.trader, a.signer],
    );
    return rows[0].id;
  }

  async upsertMarkets(markets: PerpMarket[], now: number): Promise<void> {
    await withTx(this.db, async (c) => {
      for (const m of markets) {
        await c.query(
          `insert into market (symbol, asset_id, orderbook, tick_size, base_lots_decimals, maker_fee, taker_fee, max_leverage, maintenance_fraction, tier_max_lots, active, refreshed_at)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, ${ts("$12")})
           on conflict (symbol) do update set asset_id = excluded.asset_id, orderbook = excluded.orderbook, tick_size = excluded.tick_size,
             base_lots_decimals = excluded.base_lots_decimals, maker_fee = excluded.maker_fee, taker_fee = excluded.taker_fee, max_leverage = excluded.max_leverage,
             maintenance_fraction = excluded.maintenance_fraction, tier_max_lots = excluded.tier_max_lots, active = excluded.active, refreshed_at = excluded.refreshed_at`,
          [m.symbol, m.assetId, m.marketPubkey, m.tickSize, m.baseLotsDecimals, m.makerFee, m.takerFee, m.maxLeverage, m.maintenanceFraction, m.tierMaxLots ?? null, m.active, now],
        );
      }
    });
  }

  async createGrid(accountId: number, state: GridState, sync: SyncMarks): Promise<number> {
    const cols = gridColumns(state, sync);
    const id = await liveGridRefused(state, () =>
      withTx(this.db, async (c) => {
        const { rows } = await c.query(
          `insert into grid (account_id, ${cols.map((x) => x.name).join(", ")}, stopped_at)
           values ($1, ${cols.map((x, i) => x.sql(`$${i + 2}`)).join(", ")}, case when $${cols.length + 2}::text = 'stopped' then ${ts(`$${cols.length + 3}`)} end) returning id`,
          [accountId, ...cols.map((x) => x.value), state.status, Date.now()],
        );
        const id: number = rows[0].id;
        await writeOrders(c, id, undefined, keptResting(state));
        await insertFills(c, id, state, undefined);
        return id;
      }),
    );
    this.remember(id, state);
    return id;
  }

  async saveGrid(id: number, state: GridState, sync: SyncMarks): Promise<void> {
    const cols = gridColumns(state, sync);
    const before = this.saved.get(id);
    await liveGridRefused(state, () =>
      withTx(this.db, async (c) => {
        const n = cols.length;
        const { rowCount } = await c.query({
          // the hot path's statements are named: each connection plans them once, not on every fill
          name: "save-grid",
          text: `update grid set ${cols.map((x, i) => `${x.name} = ${x.sql(`$${i + 2}`)}`).join(", ")},
             stopped_at = coalesce(stopped_at, case when $${n + 2}::text = 'stopped' then ${ts(`$${n + 3}`)} end)
           where id = $1`,
          values: [id, ...cols.map((x) => x.value), state.status, Date.now()],
        });
        if (rowCount !== 1) throw new Error(`no grid ${id}`);
        await writeOrders(c, id, before?.resting, keptResting(state));
        await insertFills(c, id, state, before?.fillKeys);
      }),
    );
    this.remember(id, state);
  }

  async loadGrids(accountId: number, statuses: GridState["status"][]): Promise<StoredGrid[]> {
    return this.load("account_id = $1 and status = any($2::text[]) order by id", [accountId, statuses]);
  }

  async getGrid(id: number): Promise<StoredGrid | null> {
    return (await this.load("id = $1", [id]))[0] ?? null;
  }

  async listGrids(accountId: number, opts: { live?: boolean; limit: number; before?: number }): Promise<StoredGrid[]> {
    const live = opts.live === undefined ? "" : `and status ${opts.live ? "" : "not "}in ('starting', 'running')`;
    return this.load(`account_id = $1 and ($2::bigint is null or id < $2) ${live} order by id desc limit $3`, [accountId, opts.before ?? null, opts.limit]);
  }

  async listGridSummaries(accountId: number, opts: { live?: boolean; limit: number; before?: number }): Promise<GridSummary[]> {
    const live = opts.live === undefined ? "" : `and status ${opts.live ? "" : "not "}in ('starting', 'running')`;
    // the grid rows only: no orders, fills or seqs are read
    const { rows } = await this.db.pool.query(
      `select *, ${ms("last_look_at")} as last_look_ms, ${ms("started_at")} as started_ms, ${ms("stopped_at")} as stopped_ms from grid
       where account_id = $1 and ($2::bigint is null or id < $2) ${live} order by id desc limit $3`,
      [accountId, opts.before ?? null, opts.limit],
    );
    return rows.map((g) => ({ id: g.id, accountId: g.account_id, state: summaryOf(gridState(g, {}, [], [])), stoppedAt: g.stopped_ms }));
  }

  async fills(gridId: number, opts: Page): Promise<FillRecord[]> {
    return (await this.fillsPage(gridId, opts)).rows;
  }

  async fillsPage(gridId: number, opts: Page): Promise<{ rows: FillRecord[]; next: number | null }> {
    const { rows } = await this.db.pool.query(
      `select ${FILL_COLUMNS} from fill where grid_id = $1 and ($2::bigint is null or id < $2) order by id desc limit $3`,
      [gridId, opts.before ?? null, opts.limit + 1],
    );
    const page = rows.slice(0, opts.limit);
    return { rows: page.map(fillRecord), next: rows.length > opts.limit ? page[page.length - 1].id : null };
  }

  async fillTotals(gridId: number): Promise<{ quoteUsd: number; feeUsd: number }> {
    const { rows } = await this.db.pool.query('select coalesce(sum(quote_usd), 0) as "quoteUsd", coalesce(sum(fee_usd), 0) as "feeUsd" from fill where grid_id = $1', [gridId]);
    return rows[0];
  }

  async addEvent(gridId: number, kind: string, message: string, at: number): Promise<void> {
    await this.db.pool.query(`insert into grid_event (grid_id, kind, message, at) values ($1, $2, $3, ${ts("$4")})`, [gridId, kind, message, at]);
  }

  async events(gridId: number, opts: Page): Promise<EventRow[]> {
    const { rows } = await this.db.pool.query(
      `select id, grid_id as "gridId", kind, message, ${ms("at")} as at from grid_event where grid_id = $1 and ($2::bigint is null or id < $2) order by id desc limit $3`,
      [gridId, opts.before ?? null, opts.limit],
    );
    return rows;
  }

  async orderTxSent(row: Omit<OrderTxRow, "id" | "status" | "slot" | "error" | "settledAt">): Promise<number> {
    const { rows } = await this.db.pool.query(
      `insert into order_tx (grid_id, kind, signature, status, levels, fast, compute_units, micro_lamports, sent_at)
       values ($1, $2, $3, 'sent', $4::int[], $5, $6, $7, ${ts("$8")}) returning id`,
      [row.gridId, row.kind, row.signature, row.levels, row.fast, row.computeUnits, row.microLamports, row.sentAt],
    );
    return rows[0].id;
  }

  async orderTxSettled(signature: string, r: { status: "confirmed" | "failed" | "unknown"; slot?: number; error?: string; at: number }): Promise<void> {
    await this.db.pool.query(`update order_tx set status = $2, slot = $3, error = $4, settled_at = ${ts("$5")} where signature = $1`, [
      signature, r.status, r.slot ?? null, r.error ?? null, r.at,
    ]);
  }

  async openOrderTxs(accountId: number): Promise<OrderTxRow[]> {
    const { rows } = await this.db.pool.query(
      `select t.id, t.grid_id as "gridId", t.kind, t.signature, t.status, coalesce(t.levels, '{}') as levels, t.fast, t.compute_units as "computeUnits",
         t.micro_lamports as "microLamports", t.slot, t.error, ${ms("t.sent_at")} as "sentAt", ${ms("t.settled_at")} as "settledAt"
       from order_tx t join grid g on g.id = t.grid_id
       where g.account_id = $1 and t.status in ('sent', 'unknown') order by t.id`,
      [accountId],
    );
    return rows;
  }

  async addAlert(a: Omit<AlertRow, "id">): Promise<number> {
    const { rows } = await this.db.pool.query(`insert into alert (account_id, grid_id, kind, message, at) values ($1, $2, $3, $4, ${ts("$5")}) returning id`, [
      a.accountId, a.gridId, a.kind, a.message, a.at,
    ]);
    return rows[0].id;
  }

  async dismissAlert(id: number, at: number): Promise<boolean> {
    const { rowCount } = await this.db.pool.query(`update alert set dismissed_at = ${ts("$2")} where id = $1 and dismissed_at is null`, [id, at]);
    return rowCount === 1;
  }

  async openAlerts(accountId: number): Promise<AlertRow[]> {
    const { rows } = await this.db.pool.query(
      `select id, account_id as "accountId", grid_id as "gridId", kind, message, ${ms("at")} as at from alert where account_id = $1 and dismissed_at is null order by id`,
      [accountId],
    );
    return rows;
  }

  async addFunding(accountId: number, rows: FundingRow[]): Promise<void> {
    await withTx(this.db, async (c) => {
      for (const r of rows) {
        await c.query(
          `insert into funding_payment (account_id, symbol, at, payment_usd, rate_pct, position_size) values ($1, $2, ${ts("$3")}, $4, $5, $6) on conflict do nothing`,
          [accountId, r.symbol, r.at, r.paymentUsd, r.ratePct, r.positionSize],
        );
      }
    });
  }

  async fundingSum(accountId: number, symbol: string, fromMs: number, toMs: number | null): Promise<number> {
    const { rows } = await this.db.pool.query(
      `select coalesce(sum(payment_usd), 0) as sum from funding_payment
       where account_id = $1 and symbol = $2 and at >= ${ts("$3")} and ($4::float8 is null or at < ${ts("$4")})`,
      [accountId, symbol, fromMs, toMs],
    );
    return rows[0].sum;
  }

  async latestFundingAt(accountId: number): Promise<number | null> {
    const { rows } = await this.db.pool.query(`select ${ms("max(at)")} as at from funding_payment where account_id = $1`, [accountId]);
    return rows[0].at;
  }

  async addPnlSnapshot(gridId: number, at: number, markTicks: number, p: GridPnl): Promise<void> {
    await this.db.pool.query(
      `insert into pnl_snapshot (grid_id, at, mark_ticks, position_lots, matched_usd, fees_usd, funding_usd, floating_usd, total_usd)
       values ($1, ${ts("$2")}, $3, $4, $5, $6, $7, $8, $9) on conflict do nothing`,
      [gridId, at, markTicks, p.positionLots, p.matchedUsd, p.feesUsd, p.fundingUsd, p.floatingUsd, p.totalUsd],
    );
  }

  async pnlSnapshots(gridId: number, opts: { limit: number }): Promise<{ at: number; markTicks: number; pnl: GridPnl }[]> {
    const { rows } = await this.db.pool.query(
      `select ${ms("at")} as at, mark_ticks, position_lots, matched_usd, fees_usd, funding_usd, floating_usd, total_usd
       from pnl_snapshot where grid_id = $1 order by at desc limit $2`,
      [gridId, opts.limit],
    );
    return rows.map((r) => ({
      at: r.at,
      markTicks: r.mark_ticks,
      pnl: { matchedUsd: r.matched_usd, feesUsd: r.fees_usd, fundingUsd: r.funding_usd, floatingUsd: r.floating_usd, totalUsd: r.total_usd, positionLots: r.position_lots },
    }));
  }

  async addUsage(rows: UsageRow[]): Promise<void> {
    await withTx(this.db, async (c) => {
      for (const r of rows) {
        await c.query(
          `insert into rpc_usage (minute, symbol, dimension, key, calls, bytes, billable_calls) values (${ts("$1")}, $2, $3, $4, $5, $6, $7)
           on conflict (minute, symbol, dimension, key) do update set calls = rpc_usage.calls + excluded.calls, bytes = rpc_usage.bytes + excluded.bytes,
             billable_calls = rpc_usage.billable_calls + excluded.billable_calls`,
          [r.minute, r.symbol, r.dimension, r.key, r.calls, r.bytes, r.billableCalls],
        );
      }
    });
  }

  async usageSince(sinceMs: number): Promise<UsageRow[]> {
    const { rows } = await this.db.pool.query(
      `select ${ms("minute")} as minute, symbol, dimension, key, calls, bytes, billable_calls as "billableCalls"
       from rpc_usage where minute >= ${ts("$1")} order by minute, symbol collate "C", dimension collate "C", key collate "C"`,
      [sinceMs],
    );
    return rows;
  }

  private remember(id: number, state: GridState): void {
    this.saved.set(id, { resting: structuredClone(keptResting(state)), fillKeys: new Set(state.fills.map(fillKey)) });
  }

  /** Grids matching `where` (on `grid`), with their orders, newest 500 fills and newest 1,000 stream seqs. */
  private async load(where: string, params: unknown[]): Promise<StoredGrid[]> {
    const { rows: grids } = await this.db.pool.query(
      `select *, ${ms("last_look_at")} as last_look_ms, ${ms("started_at")} as started_ms, ${ms("stopped_at")} as stopped_ms from grid where ${where}`,
      params,
    );
    if (!grids.length) return [];
    const ids = grids.map((g) => g.id);
    const [orders, fills, seqs] = await Promise.all([
      this.db.pool.query("select grid_id, level, side, price_ticks, remaining_lots, is_counter from grid_order where grid_id = any($1::bigint[])", [ids]),
      this.db.pool.query(
        `select * from (select ${FILL_COLUMNS}, grid_id, row_number() over (partition by grid_id order by id desc) as n from fill where grid_id = any($1::bigint[])) f
         where n <= $2 order by id`,
        [ids, KEEP_FILLS],
      ),
      this.db.pool.query(
        `select * from (select grid_id, id, seq, row_number() over (partition by grid_id order by id desc) as n from fill where grid_id = any($1::bigint[]) and via = 'stream') f
         where n <= $2 order by id`,
        [ids, KEEP_SEQS],
      ),
    ]);
    return grids.map((g) => {
      const resting: Record<number, Resting> = {};
      for (const o of orders.rows.filter((o) => o.grid_id === g.id)) resting[o.level] = { side: o.side, priceTicks: o.price_ticks, remainingLots: o.remaining_lots, counter: o.is_counter };
      const state = gridState(
        g,
        resting,
        seqs.rows.filter((r) => r.grid_id === g.id).map((r) => r.seq),
        fills.rows.filter((r) => r.grid_id === g.id).map(fillRecord),
      );
      const sync: SyncMarks = { checkedSlot: g.checked_slot ?? 0, txSlot: g.tx_slot ?? 0, fillSlot: g.fill_slot, lastLookAt: g.last_look_ms ?? 0 };
      return { id: g.id, accountId: g.account_id, state, sync, stoppedAt: g.stopped_ms };
    });
  }
}

/** A grid row as its state, with its resting orders, applied seqs and fills as given. */
function gridState(g: Record<string, any>, resting: Record<number, Resting>, appliedSeqs: string[], fills: FillRecord[]): GridState {
  return {
    config: present({ symbol: g.symbol, mode: g.mode, lower: g.lower_usd, upper: g.upper_usd, levels: g.levels, usdPerOrder: g.usd_per_order, stopBelow: g.stop_below_usd, stopAbove: g.stop_above_usd, marginBudgetUsd: g.margin_budget_usd }),
    market: frozenMarket(present({ tickSize: g.tick_size, baseLotsDecimals: g.base_lots_decimals, makerFee: g.maker_fee, takerFee: g.taker_fee, maxLeverage: g.max_leverage, maintenanceFraction: g.maintenance_fraction }) as MarketParams),
    levelTicks: g.level_ticks,
    sizeLots: g.size_lots,
    e0: g.e0,
    e: g.e,
    resting,
    appliedSeqs,
    roundTrips: g.round_trips,
    spreadUsd: g.spread_usd,
    status: g.status,
    haltReason: g.halt_reason,
    traderId: g.trader_id,
    startedAt: g.started_ms,
    basePositionLots: g.base_position_lots,
    haltKind: g.halt_kind,
    ...(g.halt_position_lots !== null && g.halt_position_lots !== undefined ? { haltPositionLots: g.halt_position_lots } : {}),
    fills,
    cashUsd: g.cash_usd,
    feesUsd: g.fees_usd,
    fundingUsd: g.funding_usd,
    stoppedBy: g.stopped_by,
    closed: g.closed,
  };
}

interface Column { name: string; value: unknown; sql: (param: string) => string }
const col = (name: string, value: unknown, sql: (param: string) => string = (p) => p): Column => ({ name, value: value ?? null, sql });

/** Every grid column a save writes, but `stopped_at`. */
function gridColumns(s: GridState, sync: SyncMarks): Column[] {
  const m = s.market;
  return [
    col("symbol", s.config.symbol),
    col("mode", s.config.mode),
    col("status", s.status),
    col("lower_usd", s.config.lower),
    col("upper_usd", s.config.upper),
    col("levels", s.config.levels),
    col("usd_per_order", s.config.usdPerOrder),
    col("stop_below_usd", s.config.stopBelow),
    col("stop_above_usd", s.config.stopAbove),
    col("margin_budget_usd", s.config.marginBudgetUsd),
    col("tick_size", m.tickSize),
    col("base_lots_decimals", m.baseLotsDecimals),
    col("maker_fee", m.makerFee),
    col("taker_fee", m.takerFee),
    col("max_leverage", m.maxLeverage),
    col("maintenance_fraction", m.maintenanceFraction),
    col("level_ticks", s.levelTicks, (p) => `${p}::bigint[]`),
    col("size_lots", s.sizeLots),
    col("e0", s.e0),
    col("e", s.e),
    col("base_position_lots", s.basePositionLots),
    col("trader_id", s.traderId),
    col("round_trips", s.roundTrips),
    col("spread_usd", s.spreadUsd),
    col("cash_usd", s.cashUsd),
    col("fees_usd", s.feesUsd),
    col("funding_usd", s.fundingUsd),
    col("closed", s.closed),
    col("halt_kind", s.haltKind),
    col("halt_position_lots", s.haltPositionLots),
    col("halt_reason", s.haltReason),
    col("stopped_by", s.stoppedBy),
    col("checked_slot", sync.checkedSlot),
    col("tx_slot", sync.txSlot),
    col("fill_slot", sync.fillSlot),
    col("last_look_at", sync.lastLookAt, ts),
    col("started_at", s.startedAt, ts),
  ];
}

/** The unique index on live grids, as `LiveGridExists`. */
async function liveGridRefused<T>(s: GridState, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    const err = e as { code?: string; constraint?: string };
    if (err.code === "23505" && err.constraint === "grid_live_one_per_market") throw new LiveGridExists(s.config.symbol);
    throw e;
  }
}

/**
 * The grid's orders from `before` (all rewritten when unknown) to `after`. A fill's change (one level gone,
 * the counter level in) is one statement: the levels deleted and the levels written never overlap.
 */
async function writeOrders(c: Q, gridId: number, before: Record<number, Resting> | undefined, after: Record<number, Resting>): Promise<void> {
  const same = (a: Resting | undefined, b: Resting) => a !== undefined && a.side === b.side && a.priceTicks === b.priceTicks && a.remainingLots === b.remainingLots && a.counter === b.counter;
  if (before === undefined) await c.query("delete from grid_order where grid_id = $1", [gridId]);
  const gone = before === undefined ? [] : Object.keys(before).map(Number).filter((k) => !(k in after));
  const deleteGone = "delete from grid_order where grid_id = $1 and level = any($2::int[])";
  const changed = Object.entries(after).filter(([k, r]) => !same(before?.[Number(k)], r));
  if (!changed.length) {
    if (gone.length) await c.query(deleteGone, [gridId, gone]);
    return;
  }
  await c.query({
    name: "save-grid-orders",
    text: `with gone as (${deleteGone})
     insert into grid_order (grid_id, level, side, price_ticks, remaining_lots, is_counter)
     select $1, * from unnest($3::int[], $4::text[], $5::bigint[], $6::bigint[], $7::boolean[])
     on conflict (grid_id, level) do update set side = excluded.side, price_ticks = excluded.price_ticks, remaining_lots = excluded.remaining_lots,
       is_counter = excluded.is_counter,
       placed_at = case when (grid_order.side, grid_order.price_ticks) is distinct from (excluded.side, excluded.price_ticks) then now() else grid_order.placed_at end`,
    values: [gridId, gone, changed.map(([k]) => Number(k)), changed.map(([, r]) => r.side), changed.map(([, r]) => r.priceTicks), changed.map(([, r]) => r.remainingLots), changed.map(([, r]) => r.counter)],
  });
}

/** The state's fills not in `known` (all when unknown); one already stored for the grid is skipped. */
async function insertFills(c: Q, gridId: number, s: GridState, known: Set<string> | undefined): Promise<void> {
  const market = frozenMarket(s.market);
  const fresh = s.fills.map((f, i) => ({ f, seq: fillKey(f, i) })).filter(({ seq }) => !known?.has(seq));
  if (!fresh.length) return;
  const amounts = fresh.map(({ f }) => fillAmounts(market, f));
  await c.query({
    name: "save-grid-fills",
    text: `insert into fill (grid_id, seq, signature, side, price_ticks, lots, via, counter_side, counter_price_ticks, quote_usd, fee_usd, found_since, at)
     select $1, seq, signature, side, price_ticks, lots, via, counter_side, counter_price_ticks, quote_usd, fee_usd, ${ts("found_since")}, ${ts("at")}
     from unnest($2::text[], $3::text[], $4::text[], $5::numeric[], $6::bigint[], $7::text[], $8::text[], $9::bigint[], $10::numeric[], $11::numeric[], $12::float8[], $13::float8[])
       as u(seq, signature, side, price_ticks, lots, via, counter_side, counter_price_ticks, quote_usd, fee_usd, found_since, at)
     on conflict (grid_id, seq) do nothing`,
    values: [
      gridId,
      fresh.map((x) => x.seq),
      fresh.map(({ f }) => f.sig ?? null),
      fresh.map(({ f }) => f.side),
      fresh.map(({ f }) => f.priceTicks),
      fresh.map(({ f }) => f.lots),
      fresh.map(({ f }) => f.via ?? "stream"),
      fresh.map(({ f }) => f.counter?.side ?? null),
      fresh.map(({ f }) => f.counter?.priceTicks ?? null),
      amounts.map((a) => a.quoteUsd),
      amounts.map((a) => a.feeUsd),
      fresh.map(({ f }) => f.since ?? null),
      fresh.map(({ f }) => f.t),
    ],
  });
}

const FILL_COLUMNS = `id, seq, signature, side, price_ticks, lots, via, counter_side, counter_price_ticks, ${ms("found_since")} as found_since, ${ms("at")} as at`;

function fillRecord(r: Record<string, any>): FillRecord {
  const counter = r.counter_side === null ? null : { side: r.counter_side, priceTicks: r.counter_price_ticks };
  const rest = present({ t: r.at, side: r.side, priceTicks: r.price_ticks, lots: r.lots, via: r.via === "stream" ? null : r.via, sig: r.signature, since: r.found_since, seq: r.seq });
  return { ...rest, counter } as FillRecord;
}

/** The object without its null fields: absent, as on a state that never had them. */
function present<T extends object>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null)) as T;
}
