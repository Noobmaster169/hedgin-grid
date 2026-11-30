import { AsyncLocalStorage } from "node:async_hooks";
import type { UsageRow as StoredUsageRow } from "./store/store.js";

/** Why a call was made. Every Triton call carries one; untagged calls count as "other". */
export type Purpose = "book-check" | "position" | "place-order" | "cancel" | "confirm" | "startup" | "page" | "stream" | "close" | "other";
export interface Pricing { perMillionCalls: number; perGb: number }
export interface UsageRow { key: string; calls: number; bytes: number; costUsd: number }
export type Range = "1h" | "24h" | "7d" | "30d";
export interface UsageReport {
  since: number;
  range: Range;
  totals: { calls: number; bytes: number; costUsd: number };
  /** Sorted by bytes, largest first. */
  byKind: UsageRow[];
  byPurpose: UsageRow[];
  series: { t: number; bytes: Partial<Record<Purpose, number>> }[];
  projected30dUsd: number;
}

interface Count { calls: number; bytes: number }
/** `billable` = calls of non-gRPC kinds, the ones Triton charges per call. */
interface PurposeCount extends Count { billable: number }

const MINUTE = 60_000;
const FETCH_TIMEOUT_MS = 30_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const RANGES: Record<Range, { span: number; step: number }> = {
  "1h": { span: HOUR, step: MINUTE },
  "24h": { span: DAY, step: HOUR },
  "7d": { span: 7 * DAY, step: HOUR },
  "30d": { span: 30 * DAY, step: DAY },
};

/** gRPC streams are billed on bandwidth only. */
const isBilledPerCall = (kind: string) => !kind.startsWith("grpc:");

/** Method names of a JSON-RPC request body (one object or a batch); [] when it isn't one. */
export function parseRpcMethods(body: unknown): string[] {
  if (typeof body !== "string") return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return [];
  }
  const items = Array.isArray(parsed) ? parsed : [parsed];
  return items.flatMap((i) => (i && typeof i === "object" && typeof (i as { method?: unknown }).method === "string" ? [(i as { method: string }).method] : []));
}

const bodyBytes = (body: unknown) => (typeof body === "string" ? Buffer.byteLength(body) : body instanceof Uint8Array ? body.byteLength : 0);

/** A row of the store's `rpc_usage` table: one minute's counters for a market (`""`: none), by kind or purpose. */
export type UsageRecord = StoredUsageRow;
/** Where finished minutes go (the store's `addUsage` / `usageSince`): `add` adds the counters to what is stored. */
export interface UsageSink {
  add(rows: UsageRecord[]): Promise<void>;
  since(ms: number): Promise<UsageRecord[]>;
}

/** One minute's counters of one market. */
interface Cell { byKind: Record<string, Count>; byPurpose: Record<string, PurposeCount> }
const LOAD_SPAN = 30 * DAY;
/** Minutes older than this are dropped from memory at each flush (the longest report is 30 days). */
const KEEP_SPAN = 31 * DAY;
const cellKey = (minute: number, symbol: string) => `${minute}|${symbol}`;

function addInto(into: Cell, kind: string, purpose: string, calls: number, bytes: number) {
  const k = (into.byKind[kind] ??= { calls: 0, bytes: 0 });
  k.calls += calls;
  k.bytes += bytes;
  const q = (into.byPurpose[purpose] ??= { calls: 0, bytes: 0, billable: 0 });
  q.calls += calls;
  q.bytes += bytes;
  if (isBilledPerCall(kind)) q.billable += calls;
}

/**
 * Counts every RPC call and byte by kind (JSON-RPC method or gRPC message type), by purpose and by market,
 * in one-minute buckets. `record` only adds to memory; `flush` writes the counts of finished minutes to the
 * sink (each count once), and `load` reads the last 30 days back at startup. Reports read memory only.
 */
export class Meter {
  readonly fetch: typeof fetch;
  private readonly sink: UsageSink;
  private readonly pricing: Pricing;
  private readonly now: () => number;
  private readonly tag = new AsyncLocalStorage<{ purpose: Purpose; symbol: string }>();
  /** Everything known, for reports: by minute, then by market. */
  private readonly buckets = new Map<number, Map<string, Cell>>();
  /** Counts not yet written to the sink, by `cellKey`. */
  private readonly unwritten = new Map<string, { minute: number; symbol: string; cell: Cell }>();

  constructor(opts: { sink: UsageSink; pricing: Pricing; now?: () => number; fetchImpl?: typeof fetch }) {
    this.sink = opts.sink;
    this.pricing = opts.pricing;
    this.now = opts.now ?? Date.now;
    const inner = opts.fetchImpl ?? globalThis.fetch;
    this.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const methods = parseRpcMethods(init?.body);
      const kinds = methods.length ? methods : ["unknown"];
      const sent = bodyBytes(init?.body);
      const count = (received: number) => {
        const share = Math.round((sent + received) / kinds.length);
        for (const k of kinds) this.record(k, 1, share);
      };
      let res: Response;
      try {
        // a stalled call must not hold the engine queue (and Stop) for minutes
        res = await inner(input, { ...init, signal: init?.signal ?? AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      } catch (e) {
        count(0);
        throw e;
      }
      let received = 0;
      try {
        received = (await res.clone().arrayBuffer()).byteLength;
      } catch {
        // an unreadable body still counts as a call
      }
      count(received);
      return res;
    }) as typeof fetch;
  }

  /** Runs `fn` with every call inside it tagged `p`, and with the market `symbol` (by default the enclosing one's). */
  withPurpose<T>(p: Purpose, fn: () => Promise<T>, symbol?: string): Promise<T> {
    return this.tag.run({ purpose: p, symbol: symbol ?? this.tag.getStore()?.symbol ?? "" }, fn);
  }

  /** Synchronous and cheap: called on every RPC call and every stream update. */
  record(kind: string, calls: number, bytes: number, purpose?: Purpose, symbol?: string): void {
    const t = this.tag.getStore();
    const p = purpose ?? t?.purpose ?? "other";
    const sym = symbol ?? t?.symbol ?? "";
    const minute = Math.floor(this.now() / MINUTE) * MINUTE;
    addInto(this.cell(minute, sym), kind, p, calls, bytes);
    const key = cellKey(minute, sym);
    let u = this.unwritten.get(key);
    if (!u) this.unwritten.set(key, (u = { minute, symbol: sym, cell: { byKind: {}, byPurpose: {} } }));
    addInto(u.cell, kind, p, calls, bytes);
  }

  private cell(minute: number, symbol: string): Cell {
    let b = this.buckets.get(minute);
    if (!b) this.buckets.set(minute, (b = new Map()));
    let c = b.get(symbol);
    if (!c) b.set(symbol, (c = { byKind: {}, byPurpose: {} }));
    return c;
  }

  /**
   * Writes the counts of every finished minute not yet written; `final` also those of the current one (on
   * shutdown). Rejects when the sink fails; those counts are then written by the next flush. First drops from memory
   * every minute older than 31 days (the sink keeps them).
   */
  async flush(final = false): Promise<void> {
    const current = Math.floor(this.now() / MINUTE) * MINUTE;
    for (const minute of this.buckets.keys()) if (minute < current - KEEP_SPAN) this.buckets.delete(minute);
    const taken = [...this.unwritten.entries()].filter(([, u]) => final || u.minute < current);
    if (!taken.length) return;
    for (const [key] of taken) this.unwritten.delete(key);
    const rows: UsageRecord[] = [];
    for (const [, u] of taken.sort((a, b) => a[1].minute - b[1].minute)) {
      for (const [key, v] of Object.entries(u.cell.byKind)) rows.push({ minute: u.minute, symbol: u.symbol, dimension: "kind", key, calls: v.calls, bytes: v.bytes, billableCalls: isBilledPerCall(key) ? v.calls : 0 });
      for (const [key, v] of Object.entries(u.cell.byPurpose)) rows.push({ minute: u.minute, symbol: u.symbol, dimension: "purpose", key, calls: v.calls, bytes: v.bytes, billableCalls: v.billable });
    }
    try {
      await this.sink.add(rows);
    } catch (e) {
      // nothing of it was stored (one transaction): put the counts back for the next flush
      for (const [key, u] of taken) {
        const now = this.unwritten.get(key);
        if (!now) this.unwritten.set(key, u);
        else for (const r of rows.filter((x) => x.minute === u.minute && x.symbol === u.symbol)) mergeRow(now.cell, r);
      }
      throw e;
    }
  }

  /** Reads the last 30 days back from the sink into memory (at startup, before anything is recorded). */
  async load(): Promise<void> {
    for (const r of await this.sink.since(this.now() - LOAD_SPAN)) mergeRow(this.cell(r.minute, r.symbol), r);
  }

  private costOf(billableCalls: number, bytes: number): number {
    return (billableCalls / 1e6) * this.pricing.perMillionCalls + (bytes / 1e9) * this.pricing.perGb;
  }

  private costBetween(from: number, to: number, symbol: string | undefined): number {
    let cost = 0;
    for (const c of this.cells(symbol)) {
      if (c.minute < from || c.minute > to) continue;
      for (const v of Object.values(c.byPurpose)) cost += this.costOf(v.billable, v.bytes);
    }
    return cost;
  }

  /** The cells of every minute, of one market only when `symbol` is given. */
  private *cells(symbol: string | undefined): Generator<Cell & { minute: number }> {
    for (const [minute, b] of this.buckets) {
      for (const [sym, c] of b) if (symbol === undefined || sym === symbol) yield { minute, ...c };
    }
  }

  /** Usage over `range`, of one market only when `symbol` is given (`""`: calls no market owns). */
  report(range: Range, symbol?: string): UsageReport {
    const now = this.now();
    const { span, step } = RANGES[range];
    const from = now - span;
    const kinds = new Map<string, Count & { billable: number }>();
    const purposes = new Map<string, PurposeCount>();
    const first = Math.floor(from / step) * step;
    const series = new Map<number, Partial<Record<Purpose, number>>>();
    for (let t = first; t <= now; t += step) series.set(t, {});
    let since = Number.POSITIVE_INFINITY;
    for (const b of this.cells(symbol)) {
      since = Math.min(since, b.minute);
      if (b.minute < from) continue;
      for (const [k, v] of Object.entries(b.byKind)) {
        const c = kinds.get(k) ?? { calls: 0, bytes: 0, billable: 0 };
        c.calls += v.calls;
        c.bytes += v.bytes;
        if (isBilledPerCall(k)) c.billable += v.calls;
        kinds.set(k, c);
      }
      const point = series.get(Math.floor(b.minute / step) * step);
      for (const [k, v] of Object.entries(b.byPurpose)) {
        const c = purposes.get(k) ?? { calls: 0, bytes: 0, billable: 0 };
        c.calls += v.calls;
        c.bytes += v.bytes;
        c.billable += v.billable;
        purposes.set(k, c);
        if (point) point[k as Purpose] = (point[k as Purpose] ?? 0) + v.bytes;
      }
    }
    const rows = (m: Map<string, Count & { billable: number }>): UsageRow[] =>
      [...m.entries()].map(([key, v]) => ({ key, calls: v.calls, bytes: v.bytes, costUsd: this.costOf(v.billable, v.bytes) })).sort((a, b) => b.bytes - a.bytes);
    const byKind = rows(kinds);
    const totals = byKind.reduce((t, r) => ({ calls: t.calls + r.calls, bytes: t.bytes + r.bytes, costUsd: t.costUsd + r.costUsd }), { calls: 0, bytes: 0, costUsd: 0 });
    if (!Number.isFinite(since)) since = now;
    const elapsed = now - since;
    const projected30dUsd = elapsed >= DAY ? this.costBetween(now - DAY, now, symbol) * 30 : elapsed > 0 ? this.costBetween(since, now, symbol) * ((30 * DAY) / elapsed) : 0;
    return {
      since,
      range,
      totals,
      byKind,
      byPurpose: rows(purposes),
      series: [...series.entries()].map(([t, bytes]) => ({ t, bytes })),
      projected30dUsd,
    };
  }
}

/** Adds a stored row's counters to a cell. */
function mergeRow(into: Cell, r: UsageRecord) {
  if (r.dimension === "kind") {
    const c = (into.byKind[r.key] ??= { calls: 0, bytes: 0 });
    c.calls += r.calls;
    c.bytes += r.bytes;
  } else {
    const c = (into.byPurpose[r.key] ??= { calls: 0, bytes: 0, billable: 0 });
    c.calls += r.calls;
    c.bytes += r.bytes;
    c.billable += r.billableCalls;
  }
}
