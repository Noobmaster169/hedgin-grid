import { describe, expect, it } from "vitest";
import { importArgs } from "../../src/store/importCli.js";

describe("npm run import-json's arguments", () => {
  it("--budget <usd> is the grid's budget; none is undefined", () => {
    expect(importArgs(["--budget", "96"])).toEqual({ reset: false, yes: false, budgetUsd: 96 });
    expect(importArgs(["--budget", "1250.5"]).budgetUsd).toBe(1250.5);
    expect(importArgs([])).toEqual({ reset: false, yes: false, budgetUsd: undefined });
  });

  it("refuses a --budget with no amount, a non-number, zero, or one given with --reset", () => {
    expect(() => importArgs(["--budget"])).toThrow(/--budget needs a positive amount of USD, as in --budget 500 \(got nothing\)/);
    expect(() => importArgs(["--budget", "-5"])).toThrow(/got -5/);
    expect(() => importArgs(["--budget", "lots"])).toThrow(/got lots/);
    expect(() => importArgs(["--budget", "0"])).toThrow(/got 0/);
    expect(() => importArgs(["--reset", "--budget", "5"])).toThrow(/not with --reset/);
  });

  it("--reset and --yes-delete as before; anything else is refused", () => {
    expect(importArgs(["--reset", "--yes-delete"])).toEqual({ reset: true, yes: true, budgetUsd: undefined });
    expect(() => importArgs(["--yes-delete"])).toThrow(/goes with --reset/);
    expect(() => importArgs(["--force"])).toThrow(/unknown argument --force/);
  });
});
