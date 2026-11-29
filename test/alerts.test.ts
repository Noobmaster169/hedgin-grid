import { describe, expect, it } from "vitest";
import { Alerts, STREAM_DOWN_ALERT_MS } from "../src/alerts.js";

const running = { status: "running" as const, haltReason: null };
const calm = { grid: running, stream: "live" as const, streamSince: 0, now: 1_000_000 };

describe("Alerts", () => {
  it("Alerts shows nothing while all is well", () => {
    expect(new Alerts().list(calm)).toEqual([]);
  });

  it("Alerts shows a halt until the grid is no longer halted, with no dismiss", () => {
    const a = new Alerts();
    const [halt] = a.list({ ...calm, grid: { status: "halted", haltReason: "position changed outside the grid" } });
    expect(halt).toMatchObject({ id: "halt", kind: "halt", dismissible: false, at: null });
    expect(halt!.message).toMatch(/position changed outside the grid/);
    expect(a.list({ ...calm, grid: { status: "stopped", haltReason: null } })).toEqual([]);
  });

  it("Alerts shows a stream outage only after it lasts 2 minutes, and only while a grid runs", () => {
    const a = new Alerts();
    const down = { ...calm, stream: "offline" as const, streamSince: calm.now - STREAM_DOWN_ALERT_MS + 1 };
    expect(a.list(down)).toEqual([]);
    const [alert] = a.list({ ...down, streamSince: calm.now - STREAM_DOWN_ALERT_MS });
    expect(alert).toMatchObject({ id: "stream-down", dismissible: false, at: calm.now - STREAM_DOWN_ALERT_MS });
    expect(a.list({ ...down, streamSince: 0, grid: { status: "stopped", haltReason: null } })).toEqual([]);
  });

  it("Alerts keeps an event until it is dismissed, newest first", () => {
    const a = new Alerts();
    a.raise("close-failed", "close failed: blockhash expired", 10);
    a.raise("missed-while-live", "2 fills missed", 20);
    expect(a.list(calm).map((x) => [x.kind, x.dismissible])).toEqual([["missed-while-live", true], ["close-failed", true]]);
    const id = a.list(calm)[1]!.id;
    expect(a.dismiss(id)).toBe(true);
    expect(a.dismiss(id)).toBe(false);
    expect(a.list(calm).map((x) => x.kind)).toEqual(["missed-while-live"]);
  });

  it("Alerts keeps the last 20 events", () => {
    const a = new Alerts();
    for (let i = 0; i < 25; i++) a.raise("close-failed", `n${i}`, i);
    expect(a.list(calm)).toHaveLength(20);
    expect(a.list(calm)[0]!.message).toBe("n24");
  });
});
