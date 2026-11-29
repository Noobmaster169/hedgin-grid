import { describe, expect, it } from "vitest";
import { Alerts, STREAM_DOWN_ALERT_MS } from "../src/alerts.js";
import { MemoryStore } from "../src/store/memoryStore.js";

const running = { id: 1, symbol: "SOL", status: "running" as const, haltReason: null };
const calm = { grids: [running], stream: "live" as const, streamSince: 0, now: 1_000_000 };

async function alertsOn(store = new MemoryStore()) {
  const accountId = await store.ensureAccount({ vault: "v", trader: "t", signer: "s" });
  const a = new Alerts(store, accountId, () => undefined);
  await a.load();
  return { a, store, accountId };
}

describe("Alerts", () => {
  it("Alerts shows nothing while all is well", async () => {
    const { a } = await alertsOn();
    expect(a.list(calm)).toEqual([]);
  });

  it("Alerts shows a halt until the grid is no longer halted, with no dismiss", async () => {
    const { a } = await alertsOn();
    const [halt] = a.list({ ...calm, grids: [{ ...running, id: 4, status: "halted", haltReason: "position changed outside the grid" }] });
    expect(halt).toMatchObject({ id: "halt:4", kind: "halt", dismissible: false, at: null });
    expect(halt!.message).toMatch(/position changed outside the grid/);
    expect(a.list({ ...calm, grids: [{ ...running, status: "stopped" }] })).toEqual([]);
  });

  it("Alerts shows a halt per halted grid", async () => {
    const { a } = await alertsOn();
    const grids = [{ ...running, id: 2, status: "halted" as const, haltReason: "a" }, { id: 3, symbol: "BTC", status: "halted" as const, haltReason: "b" }];
    expect(a.list({ ...calm, grids }).map((x) => x.id)).toEqual(["halt:2", "halt:3"]);
  });

  it("Alerts shows a stream outage only after it lasts 2 minutes, and only while a grid runs", async () => {
    const { a } = await alertsOn();
    const down = { ...calm, stream: "offline" as const, streamSince: calm.now - STREAM_DOWN_ALERT_MS + 1 };
    expect(a.list(down)).toEqual([]);
    const [alert] = a.list({ ...down, streamSince: calm.now - STREAM_DOWN_ALERT_MS });
    expect(alert).toMatchObject({ id: "stream-down", dismissible: false, at: calm.now - STREAM_DOWN_ALERT_MS });
    expect(a.list({ ...down, streamSince: 0, grids: [{ ...running, status: "stopped" }] })).toEqual([]);
  });

  it("Alerts keeps an event until it is dismissed, newest first", async () => {
    const { a } = await alertsOn();
    await a.raise("close-failed", "close failed: blockhash expired", 10);
    await a.raise("missed-while-live", "2 fills missed", 20);
    expect(a.list(calm).map((x) => [x.kind, x.dismissible])).toEqual([["missed-while-live", true], ["close-failed", true]]);
    const id = a.list(calm)[1]!.id;
    expect(id).toMatch(/^e:\d+$/);
    expect(await a.dismiss(id)).toBe(true);
    expect(await a.dismiss(id)).toBe(false);
    expect(await a.dismiss("halt:1")).toBe(false);
    expect(a.list(calm).map((x) => x.kind)).toEqual(["missed-while-live"]);
  });

  it("Alerts shows the last 20 events", async () => {
    const { a } = await alertsOn();
    for (let i = 0; i < 25; i++) await a.raise("close-failed", `n${i}`, i);
    expect(a.list(calm)).toHaveLength(20);
    expect(a.list(calm)[0]!.message).toBe("n24");
  });

  it("Alerts keeps at most the newest 200 events in memory", async () => {
    const store = new MemoryStore();
    const { a, accountId } = await alertsOn(store);
    for (let i = 0; i < 205; i++) await a.raise("close-failed", `n${i}`, i);
    const ids = (await store.openAlerts(accountId)).map((r) => `e:${r.id}`);
    // the 5 oldest are no longer in memory: dismissing one finds nothing to dismiss
    expect(await a.dismiss(ids[4]!)).toBe(false);
    expect(await a.dismiss(ids[5]!)).toBe(true);
    // at startup too: 204 open rows, the newest 200 loaded
    const after = new Alerts(store, accountId, () => undefined);
    await after.load();
    expect(await after.dismiss(ids[3]!)).toBe(false);
    expect(await after.dismiss(ids[4]!)).toBe(true);
  });

  it("an event alert survives a restart until it is dismissed", async () => {
    const store = new MemoryStore();
    const { a, accountId } = await alertsOn(store);
    await a.raise("stop-triggered", "Stop price reached", 5, 9);
    await a.raise("close-failed", "close failed", 6);
    const after = new Alerts(store, accountId, () => undefined);
    expect(after.list(calm)).toEqual([]);
    await after.load();
    expect(after.list(calm).map((x) => [x.kind, x.message, x.at])).toEqual([["close-failed", "close failed", 6], ["stop-triggered", "Stop price reached", 5]]);
    expect(await after.dismiss(after.list(calm)[1]!.id)).toBe(true);
    const third = new Alerts(store, accountId, () => undefined);
    await third.load();
    expect(third.list(calm).map((x) => x.kind)).toEqual(["close-failed"]);
    expect((await store.openAlerts(accountId)).map((r) => r.gridId)).toEqual([null]);
  });

  it("an event the store could not keep is still shown, and can be dismissed", async () => {
    const store = new MemoryStore();
    const logs: string[] = [];
    const accountId = await store.ensureAccount({ vault: "v", trader: "t", signer: "s" });
    const a = new Alerts(store, accountId, (m) => logs.push(m));
    store.addAlert = async () => {
      throw new Error("database down");
    };
    await a.raise("close-failed", "close failed", 6);
    const [shown] = a.list(calm);
    expect(shown).toMatchObject({ kind: "close-failed", dismissible: true });
    expect(logs.join("\n")).toMatch(/database down/);
    expect(await a.dismiss(shown!.id)).toBe(true);
    expect(a.list(calm)).toEqual([]);
  });

  it("every alert names its grid: an event the grid raised, a halt its grid; the stream and an event of no grid null", async () => {
    const store = new MemoryStore();
    const { a, accountId } = await alertsOn(store);
    await a.raise("stop-triggered", "Stop price reached", 5, 9);
    await a.raise("close-failed", "close failed", 6);
    const down = { grids: [running, { id: 4, symbol: "BTC", status: "halted" as const, haltReason: "x" }], stream: "offline" as const, streamSince: 0, now: STREAM_DOWN_ALERT_MS };
    expect(a.list(down).map((x) => [x.kind, x.gridId])).toEqual([["halt", 4], ["stream-down", null], ["close-failed", null], ["stop-triggered", 9]]);
    const after = new Alerts(store, accountId, () => undefined);
    await after.load();
    expect(after.list(calm).map((x) => [x.kind, x.gridId])).toEqual([["close-failed", null], ["stop-triggered", 9]]);
  });
});
