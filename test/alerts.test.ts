import { describe, expect, it } from "vitest";
import { Alerts, PHOENIX_CANCELS, STREAM_DOWN_ALERT_MS, guardAlert, intervalText } from "../src/alerts.js";
import { type MarketParams, applyFill, buildGrid } from "../src/grid.js";
import { accountMargin, guard } from "../src/margin.js";
import { MemoryStore } from "../src/store/memoryStore.js";

const running = { id: 1, symbol: "SOL", status: "running" as const, haltReason: null };
const calm = { grids: [running], stream: "live" as const, streamSince: 0, now: 1_000_000, bookCheckSeconds: 300 };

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

  it("the stream-down alert names the configured book check interval", async () => {
    const { a } = await alertsOn();
    const down = { ...calm, stream: "offline" as const, streamSince: calm.now - 3 * 60_000 };
    expect(a.list(down)[0]!.message).toBe("Fill stream down for 3 min: fills reach the grid only through book checks (every 5 min) until it reconnects.");
    expect(a.list({ ...down, bookCheckSeconds: 45 })[0]!.message).toBe("Fill stream down for 3 min: fills reach the grid only through book checks (every 45 s) until it reconnects.");
    expect(a.list({ ...down, bookCheckSeconds: 120 })[0]!.message).toContain("(every 2 min)");
    expect([intervalText(5), intervalText(60), intervalText(90), intervalText(600)]).toEqual(["5 s", "1 min", "90 s", "10 min"]);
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
    const down = { grids: [running, { id: 4, symbol: "BTC", status: "halted" as const, haltReason: "x" }], stream: "offline" as const, streamSince: 0, now: STREAM_DOWN_ALERT_MS, bookCheckSeconds: 300 };
    expect(a.list(down).map((x) => [x.kind, x.gridId])).toEqual([["halt", 4], ["stream-down", null], ["close-failed", null], ["stop-triggered", 9]]);
    const after = new Alerts(store, accountId, () => undefined);
    await after.load();
    expect(after.list(calm).map((x) => [x.kind, x.gridId])).toEqual([["close-failed", null], ["stop-triggered", 9]]);
  });
});

describe("the account guard's alerts: exact texts on the worked example", () => {
  // the plan's grid (90–110, 20 levels, 498 lots, 25x, budget 2000) after ten buys down to 90: 49.8 SOL long, cash −4706.10
  const M: MarketParams = { tickSize: 100, baseLotsDecimals: 2, maxLeverage: 25, maintenanceFraction: 0.02 };
  const built = buildGrid({ symbol: "SOL", lower: 90, upper: 110, levels: 20, usdPerOrder: 500, marginBudgetUsd: 2000 }, M, 100.3, 0);
  if ("error" in built) throw new Error(built.error);
  const down = [99, 98, 97, 96, 95, 94, 93, 92, 91, 90].reduce((s, p, i) => applyFill(s, { seq: `d${i}`, priceTicks: p * 100, lots: s.sizeLots, side: "buy" }).state, built);
  const sol = { id: 7, symbol: "SOL", budgetUsd: 2000 };
  const at = (collateral: number, price: number) => {
    // Phoenix's position after the ten buys: 49.8 SOL, a virtual quote of −$4,706.10
    const grids = [{ g: down, priceTicks: price * 100, position: { lots: 4980, virtualQuoteUsd: -4706.1 } }];
    const a = accountMargin(grids, collateral);
    return guard(a, grids).map((f) => guardAlert(f, a, f.kind === "grid-over-budget" ? sol : null, 5));
  };

  it("at 88 with $2,500 of collateral: none (budget left $1,676.30 against $87.65; equity $2,176.30 against a $131.47 cancel margin)", () => {
    expect(at(2500, 88)).toEqual([]);
  });

  it("over-allocated: the budgets, the collateral and the shortfall", () => {
    expect(at(1500, 88)).toEqual([{ id: "over-allocated", kind: "over-allocated", gridId: null, at: 5, dismissible: false, message: "Your grids' budgets no longer fit your account: $1676.30 is set aside but the account's equity on Phoenix is about $1176.30 ($500.00 short). Add margin or stop a grid." }]);
  });

  it("at 50 with $2,300: margin low (equity $83.90, cancel margin $74.70) and the grid over its budget (−$216.10 left, $49.80 needed)", () => {
    expect(at(2300, 50)).toEqual([
      { id: "margin-low", kind: "margin-low", gridId: null, at: 5, dismissible: false, message: "Account margin is low: equity is about $83.90 and Phoenix cancels every resting order of the account below about $74.70. Add margin or stop a grid." },
      { id: "grid-over-budget:7", kind: "grid-over-budget", gridId: 7, at: 5, dismissible: false, message: "SOL grid #7 has used up its budget: −$216.10 is left of $2000.00, below the $49.80 its position needs. It is now leaning on the rest of the account." },
    ]);
  });

  it("a budget left above zero shows unsigned", () => {
    // at 55: budget left 2000 − 4706.10 + 2739 = 32.90; maintenance 0.5 × 49.8 × 55 ÷ 25 = 54.78
    expect(at(10_000, 55).map((x) => x!.message)).toEqual(["SOL grid #7 has used up its budget: $32.90 is left of $2000.00, below the $54.78 its position needs. It is now leaning on the rest of the account."]);
  });

  it("the guard's alerts are listed while given; a halt in low margin says why the orders vanished", async () => {
    const { a } = await alertsOn();
    const guardAlerts = at(1500, 88).filter((x) => x !== null);
    expect(a.list({ ...calm, guard: guardAlerts }).map((x) => x.id)).toEqual(["over-allocated"]);
    expect(a.list(calm)).toEqual([]);
    const [halt] = a.list({ ...calm, grids: [{ ...running, status: "halted", haltReason: "none of the grid's orders are on the book", marginLowHalt: true }] });
    expect(halt!.message).toBe("SOL grid halted: none of the grid's orders are on the book. Its orders were cancelled; the position is left open. Phoenix cancels an account's orders when its equity falls below its cancel margin.");
    expect(halt!.message.endsWith(PHOENIX_CANCELS)).toBe(true);
  });

  it("a halt whose cancel failed says its orders may still be on the book", async () => {
    const { a } = await alertsOn();
    const [halt] = a.list({ ...calm, grids: [{ ...running, status: "halted", haltReason: "an unexpected buy order at $105 on the book (its orders could NOT be cancelled: press Stop to cancel them)" }] });
    expect(halt!.message).toBe("SOL grid halted: an unexpected buy order at $105 on the book (its orders could NOT be cancelled: press Stop to cancel them). Its orders may still be on the book: press Stop to cancel them. The position is left open.");
  });
});
