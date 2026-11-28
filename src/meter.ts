import { AsyncLocalStorage } from "node:async_hooks";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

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
interface Bucket { minute: number; byKind: Record<string, Count>; byPurpose: Record<string, PurposeCount> }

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

/**
 * Counts every RPC call and byte by kind (JSON-RPC method or gRPC message type) and by purpose, in
 * one-minute buckets. Finished minutes are appended to a JSONL file, so history survives restarts.
 */
export class Meter {
  readonly fetch: typeof fetch;
  private readonly file: string;
  private readonly pricing: Pricing;
  private readonly now: () => number;
  private readonly purpose = new AsyncLocalStorage<Purpose>();
  private readonly buckets = new Map<number, Bucket>();
  private readonly flushed = new Set<number>();

  constructor(opts: { file: string; pricing: Pricing; now?: () => number; fetchImpl?: typeof fetch }) {
    this.file = opts.file;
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

  /** Runs `fn` with every call inside it tagged `p`. */
  withPurpose<T>(p: Purpose, fn: () => Promise<T>): Promise<T> {
    return this.purpose.run(p, fn);
  }

  record(kind: string, calls: number, bytes: number, purpose?: Purpose): void {
    const p = purpose ?? this.purpose.getStore() ?? "other";
    const minute = Math.floor(this.now() / MINUTE) * MINUTE;
    let b = this.buckets.get(minute);
    if (!b) this.buckets.set(minute, (b = { minute, byKind: {}, byPurpose: {} }));
    const k = (b.byKind[kind] ??= { calls: 0, bytes: 0 });
    k.calls += calls;
    k.bytes += bytes;
    const q = (b.byPurpose[p] ??= { calls: 0, bytes: 0, billable: 0 });
    q.calls += calls;
    q.bytes += bytes;
    if (isBilledPerCall(kind)) q.billable += calls;
  }

  /** Appends every finished, not yet written minute; `final` also writes the current one (on shutdown). */
  flush(final = false): void {
    const current = Math.floor(this.now() / MINUTE) * MINUTE;
    const lines: string[] = [];
    for (const b of [...this.buckets.values()].sort((x, y) => x.minute - y.minute)) {
      if (this.flushed.has(b.minute) || (!final && b.minute >= current)) continue;
      lines.push(JSON.stringify(b));
      this.flushed.add(b.minute);
    }
    if (!lines.length) return;
    mkdirSync(dirname(this.file), { recursive: true });
    appendFileSync(this.file, `${lines.join("\n")}\n`);
  }

  /** Reads the file back into memory; unreadable lines are skipped. */
  load(): void {
    if (!existsSync(this.file)) return;
    for (const line of readFileSync(this.file, "utf8").split("\n")) {
      if (!line.trim()) continue;
      let b: Bucket;
      try {
        b = JSON.parse(line) as Bucket;
      } catch {
        continue;
      }
      if (!Number.isFinite(b.minute)) continue;
      const into = this.buckets.get(b.minute) ?? { minute: b.minute, byKind: {}, byPurpose: {} };
      for (const [k, v] of Object.entries(b.byKind ?? {})) {
        const c = (into.byKind[k] ??= { calls: 0, bytes: 0 });
        c.calls += v.calls;
        c.bytes += v.bytes;
      }
      for (const [k, v] of Object.entries(b.byPurpose ?? {})) {
        const c = (into.byPurpose[k] ??= { calls: 0, bytes: 0, billable: 0 });
        c.calls += v.calls;
        c.bytes += v.bytes;
        c.billable += v.billable ?? 0;
      }
      this.buckets.set(b.minute, into);
      this.flushed.add(b.minute);
    }
  }

  private costOf(billableCalls: number, bytes: number): number {
    return (billableCalls / 1e6) * this.pricing.perMillionCalls + (bytes / 1e9) * this.pricing.perGb;
  }

  private costBetween(from: number, to: number): number {
    let cost = 0;
    for (const b of this.buckets.values()) {
      if (b.minute < from || b.minute > to) continue;
      for (const v of Object.values(b.byPurpose)) cost += this.costOf(v.billable, v.bytes);
    }
    return cost;
  }

  report(range: Range): UsageReport {
    const now = this.now();
    const { span, step } = RANGES[range];
    const from = now - span;
    const kinds = new Map<string, Count & { billable: number }>();
    const purposes = new Map<string, PurposeCount>();
    const first = Math.floor(from / step) * step;
    const series = new Map<number, Partial<Record<Purpose, number>>>();
    for (let t = first; t <= now; t += step) series.set(t, {});
    let since = Number.POSITIVE_INFINITY;
    for (const b of this.buckets.values()) {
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
    const projected30dUsd = elapsed >= DAY ? this.costBetween(now - DAY, now) * 30 : elapsed > 0 ? this.costBetween(since, now) * ((30 * DAY) / elapsed) : 0;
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
