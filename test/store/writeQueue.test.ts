import { describe, expect, it } from "vitest";
import { WriteQueue } from "../../src/store/writeQueue.js";

const later = () => {
  let open!: () => void;
  const p = new Promise<void>((r) => (open = r));
  return { p, open };
};

describe("WriteQueue", () => {
  it("runs writes one at a time, in order, without the caller waiting", async () => {
    const q = new WriteQueue(() => undefined);
    const done: number[] = [];
    const gate = later();
    q.push("a", async () => (await gate.p, void done.push(1)));
    q.push("b", async () => void done.push(2));
    expect(done).toEqual([]);
    gate.open();
    await q.idle();
    expect(done).toEqual([1, 2]);
  });

  it("a failed write is logged and the next one still runs", async () => {
    const logs: string[] = [];
    const q = new WriteQueue((m) => logs.push(m));
    const done: string[] = [];
    q.push("event", async () => {
      throw new Error("database down");
    });
    q.push("event", () => {
      throw new Error("sync throw");
    });
    q.push("event", async () => void done.push("ok"));
    await q.idle();
    expect(done).toEqual(["ok"]);
    expect(logs).toEqual([expect.stringMatching(/event.*database down/), expect.stringMatching(/sync throw/)]);
  });

  it("drops writes beyond its limit, saying so once until it drains", async () => {
    const logs: string[] = [];
    const q = new WriteQueue((m) => logs.push(m), 2);
    const gate = later();
    const done: number[] = [];
    q.push("w", async () => (await gate.p, void done.push(0)));
    for (let i = 1; i <= 4; i++) q.push("w", async () => void done.push(i));
    gate.open();
    await q.idle();
    expect(done).toEqual([0, 1]);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/dropped/);
    q.push("w", async () => void done.push(9));
    await q.idle();
    expect(done).toEqual([0, 1, 9]);
  });
});
