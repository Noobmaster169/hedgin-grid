import { describe, expect, it } from "vitest";
import { importAccount, importArgs } from "../../src/store/importCli.js";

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

describe("what npm run import-json reads of the account for the largest sensible budget (Phoenix's public API)", () => {
  const ui = (s: string) => ({ ui: s });
  /** Answers Phoenix's trader view with `view` (404 when null) and its funding history with 404. */
  const fake = (view: unknown): typeof fetch =>
    (async (url: string | URL | Request) => (String(url).includes("/v1/view/trader/") && view !== null ? new Response(JSON.stringify(view)) : new Response("no", { status: 404 }))) as typeof fetch;

  it("the equity is Phoenix's portfolioValue; other markets with a position are named; funding unreadable is null", async () => {
    const view = { portfolioValue: ui("1004.60"), positions: [{ symbol: "SOL", positionSize: ui("0.49") }, { symbol: "BTC", positionSize: ui("") }, { symbol: "ETH", positionSize: ui("-0.1") }] };
    expect(await importAccount("trader", "vault", "SOL", 0, fake(view))).toEqual({ equityUsd: 1004.6, fundingUsd: null, others: ["ETH"] });
  });

  it("null when the trader view cannot be read or has no portfolioValue", async () => {
    expect(await importAccount("trader", "vault", "SOL", 0, fake(null))).toBeNull();
    expect(await importAccount("trader", "vault", "SOL", 0, fake({ positions: [] }))).toBeNull();
  });
});
