import { describe, expect, it } from "vitest";
import { runCheckMargin } from "../src/checkMarginCli.js";

const TRADER = "4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T";
const ui = (v: string) => ({ ui: v });
const state = { account: { trader: TRADER, collateralUsd: 1000, equityUsd: 1000, initialMarginUsd: 0, maintenanceMarginUsd: 0, cancelMarginUsd: 0, outside: [] }, grids: [] };
const view = { collateralBalance: ui("1000"), effectiveCollateral: ui("1000"), portfolioValue: ui("1000"), initialMargin: ui("0"), maintenanceMargin: ui("0"), cancelMargin: ui("0"), unrealizedPnl: ui("0"), discountedUnrealizedPnl: ui("0"), positions: [] };
/** Answers the bot's state and Phoenix's trader view from memory; nothing reaches the network. */
const fake = (bot: unknown, phoenix: unknown, urls: string[] = []) =>
  (async (url: string) => {
    urls.push(url);
    if (url.endsWith("/api/state")) return bot === null ? new Response("", { status: 503 }) : new Response(JSON.stringify(bot));
    return new Response(JSON.stringify(phoenix));
  }) as unknown as typeof fetch;

describe("npm run check-margin", () => {
  it("reads the bot and Phoenix's trader view, prints the rows and exits 0 when they agree", async () => {
    const lines: string[] = [];
    const urls: string[] = [];
    const code = await runCheckMargin("http://127.0.0.1:9/", "/nowhere", { out: (l) => lines.push(l), fetchFn: fake(state, view, urls), now: () => new Date(0) });
    expect(code).toBe(0);
    expect(urls).toEqual(["http://127.0.0.1:9/api/state", `https://perp-api.phoenix.trade/v1/view/trader/${TRADER}`]);
    expect(lines[0]).toBe(`bot http://127.0.0.1:9, trader ${TRADER}, at 1970-01-01T00:00:00.000Z`);
    expect(lines.at(-1)).toMatch(/^\nok: every checked figure is within tolerance/);
  });

  it("exits 1 naming a row out of tolerance, and 2 when a side cannot be read", async () => {
    const lines: string[] = [];
    expect(await runCheckMargin("http://b", "/nowhere", { out: (l) => lines.push(l), fetchFn: fake({ ...state, account: { ...state.account, equityUsd: 900 } }, view) })).toBe(1);
    expect(lines.at(-1)).toMatch(/FAIL: Equity out of tolerance/);
    const errs: string[] = [];
    expect(await runCheckMargin("http://b", "/nowhere", { out: () => undefined, errOut: (l) => errs.push(l), fetchFn: fake(null, view) })).toBe(2);
    expect(errs).toEqual(["check-margin: cannot read the bot's state at http://b/api/state: http://b/api/state answered 503"]);
  });
});
