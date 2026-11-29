import type { AccountPosition } from "./margin.js";

/** The vault's settled trader on Phoenix: every market's position and the collateral, from one read. */
export interface AccountSnapshot {
  slot: number;
  collateralUsd: number;
  /**
   * assetId → the position as Phoenix keeps it: signed base lots and its virtual quote (USD, negative for a long;
   * Phoenix's unrealised P&L is virtual quote + lots at the mark). A market with no key holds no position.
   */
  positions: Map<number, AccountPosition>;
}

const copy = (s: AccountSnapshot): AccountSnapshot => ({ ...s, positions: new Map([...s.positions].map(([k, p]) => [k, { ...p }])) });

/** How long a snapshot serves later requests (at or below its slot) without a new read. */
const FRESH_MS = 1_000;

/**
 * The one settled trader read the account's grids share. A read in flight serves every caller it satisfies
 * (one asking for its slot or an earlier one); a snapshot under a second old serves a request at or below
 * its slot. A failed read is never cached: each of its callers gets the error.
 */
export class AccountReader {
  private inflight: { minSlot: number; p: Promise<AccountSnapshot> }[] = [];
  private cached: { s: AccountSnapshot; at: number } | null = null;
  private listeners: ((s: AccountSnapshot) => void)[] = [];

  constructor(
    private readonly readFn: (minSlot: number) => Promise<AccountSnapshot>,
    private readonly now: () => number = Date.now,
  ) {}

  /** Each caller gets its own copy: one changing its snapshot never changes another's. */
  read(minSlot: number): Promise<AccountSnapshot> {
    return this.shared(minSlot).then(copy);
  }

  private shared(minSlot: number): Promise<AccountSnapshot> {
    const c = this.cached;
    if (c && c.s.slot >= minSlot && this.now() - c.at < FRESH_MS) return Promise.resolve(c.s);
    const shared = this.inflight.find((r) => r.minSlot >= minSlot);
    if (shared) return shared.p;
    // its age counts from when it was asked for: the chain may have moved on while it was read
    const at = this.now();
    const entry = { minSlot, p: this.readFn(minSlot) };
    this.inflight.push(entry);
    const done = () => void (this.inflight = this.inflight.filter((r) => r !== entry));
    entry.p.then(
      (s) => {
        done();
        if (!this.cached || s.slot >= this.cached.s.slot) this.cached = { s, at };
        const newest = this.cached!.s;
        for (const l of this.listeners) {
          try {
            l(copy(newest));
          } catch {
            // a listener's trouble is its own: the read's callers still get their snapshot
          }
        }
      },
      done,
    );
    return entry.p;
  }

  /** `fn` is called after every good read (once per read, however many callers share it) with the newest snapshot, before the read's callers resume. */
  onRead(fn: (s: AccountSnapshot) => void): void {
    this.listeners.push(fn);
  }

  /** The newest snapshot read, or null before the first one. */
  last(): AccountSnapshot | null {
    return this.cached ? copy(this.cached.s) : null;
  }

  /** When the newest snapshot was asked for (ms), or null before the first one. */
  lastAt(): number | null {
    return this.cached?.at ?? null;
  }
}

/**
 * Keeps the account read whether or not a grid runs: once now (`first`, which never rejects: a failure is
 * logged and startup goes on), then every `ms` through the shared reader (a grid's own read in the same second
 * is shared). Each good read calls `onRead` (the state push). `stop` ends the timer at shutdown.
 */
export function keepAccountRead(reader: AccountReader, ms: number, onRead: () => void, log: (msg: string) => void): { first: Promise<void>; stop(): void } {
  const once = () =>
    reader.read(0).then(
      () => {
        onRead();
      },
      (e: unknown) => {
        log(`account read failed (the last figures stay, with their age): ${e instanceof Error ? e.message : String(e)}`);
      },
    );
  const first = once();
  const t = setInterval(() => void once(), ms);
  return { first, stop: () => clearInterval(t) };
}
