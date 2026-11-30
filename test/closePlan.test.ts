import { describe, expect, it } from "vitest";
import { closePlan } from "../src/closePlan.js";

describe("closePlan (shared by the engine and the Stop modal)", () => {
  it("closes the grid's part", () => {
    expect(closePlan(149, 100)).toEqual({ side: "sell", lots: 49 });
    expect(closePlan(-30, null)).toEqual({ side: "buy", lots: 30 });
  });
  it("nothing to close when flat or at zero", () => {
    expect(closePlan(100, 100)).toEqual({ nothing: "nothing to close" });
    expect(closePlan(0, 100)).toEqual({ nothing: "nothing to close" });
    expect(closePlan(0, null)).toEqual({ nothing: "nothing to close" });
  });
  it("a grid part opposite to the position is not closed", () => {
    expect(closePlan(70, 100)).toEqual({ nothing: expect.stringMatching(/offsets/) });
  });
  it("a part that crosses zero closes only down to flat", () => {
    expect(closePlan(-50, 100)).toEqual({ side: "buy", lots: 50 });
  });
  it("given the position the grid expects, a position that is not it closes nothing (its part is not known)", () => {
    expect(closePlan(1149, 100, 149)).toEqual({ nothing: expect.stringMatching(/not the one this grid expects/) });
    expect(closePlan(-351, 100, 149)).toEqual({ nothing: expect.stringMatching(/not the one this grid expects/) });
    expect(closePlan(149, 100, 149)).toEqual({ side: "sell", lots: 49 });
  });
});
