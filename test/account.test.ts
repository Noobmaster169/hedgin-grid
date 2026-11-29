import { describe, expect, it } from "vitest";
import { AccountReader, type AccountSnapshot } from "../src/account.js";

/** A read function whose calls are resolved or rejected by hand. */
function chain() {
  const calls: { minSlot: number; resolve(s: AccountSnapshot): void; reject(e: Error): void }[] = [];
  const read = (minSlot: number) => new Promise<AccountSnapshot>((resolve, reject) => void calls.push({ minSlot, resolve, reject }));
  return { calls, read };
}
const snap = (slot: number, lots = 5): AccountSnapshot => ({ slot, collateralUsd: 1000, positions: new Map([[1, lots]]) });

describe("AccountReader", () => {
  it("three callers within one read share it", async () => {
    const c = chain();
    const r = new AccountReader(c.read, () => 0);
    const all = Promise.all([r.read(10), r.read(5), r.read(10)]);
    expect(c.calls).toHaveLength(1);
    c.calls[0]!.resolve(snap(12));
    const got = await all;
    expect(got.map((s) => s.slot)).toEqual([12, 12, 12]);
    expect(r.last()?.slot).toBe(12);
  });

  it("a caller asking for a later slot than the read in flight gets its own read", async () => {
    const c = chain();
    const r = new AccountReader(c.read, () => 0);
    const a = r.read(10);
    const b = r.read(11);
    expect(c.calls.map((x) => x.minSlot)).toEqual([10, 11]);
    c.calls[0]!.resolve(snap(10));
    c.calls[1]!.resolve(snap(11));
    expect((await a).slot).toBe(10);
    expect((await b).slot).toBe(11);
  });

  it("a cached snapshot serves a request at or below its slot for under a second", async () => {
    const c = chain();
    let now = 1_000;
    const r = new AccountReader(c.read, () => now);
    const first = r.read(0);
    c.calls[0]!.resolve(snap(20));
    await first;
    now = 1_999;
    expect((await r.read(20)).slot).toBe(20);
    expect(c.calls).toHaveLength(1);
    // a second old: read again
    now = 2_000;
    const again = r.read(20);
    expect(c.calls).toHaveLength(2);
    c.calls[1]!.resolve(snap(21));
    expect((await again).slot).toBe(21);
  });

  it("a cached snapshot is not used for a later minSlot", async () => {
    const c = chain();
    const r = new AccountReader(c.read, () => 0);
    const first = r.read(0);
    c.calls[0]!.resolve(snap(20));
    await first;
    const later = r.read(21);
    expect(c.calls).toHaveLength(2);
    expect(c.calls[1]!.minSlot).toBe(21);
    c.calls[1]!.resolve(snap(21, 7));
    expect((await later).positions.get(1)).toBe(7);
  });

  it("a read that fails is not cached", async () => {
    const c = chain();
    const r = new AccountReader(c.read, () => 0);
    const a = r.read(5);
    const b = r.read(5);
    c.calls[0]!.reject(new Error("rpc down"));
    await expect(a).rejects.toThrow("rpc down");
    await expect(b).rejects.toThrow("rpc down");
    expect(r.last()).toBeNull();
    const again = r.read(5);
    expect(c.calls).toHaveLength(2);
    c.calls[1]!.resolve(snap(6));
    expect((await again).slot).toBe(6);
  });

  it("one caller changing its snapshot changes no other caller's, nor the cache", async () => {
    const c = chain();
    const r = new AccountReader(c.read, () => 0);
    const both = Promise.all([r.read(1), r.read(1)]);
    c.calls[0]!.resolve(snap(5));
    const [a, b] = await both;
    a.positions.set(1, 999);
    a.positions.set(2, 3);
    expect(b.positions.get(1)).toBe(5);
    expect((await r.read(5)).positions).toEqual(new Map([[1, 5]]));
    expect(r.last()?.positions.get(2)).toBeUndefined();
  });
});
