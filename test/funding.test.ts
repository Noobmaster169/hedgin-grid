import { describe, expect, it } from "vitest";
import { fetchFundingSince, parsePhoenixMarkets, sumFunding } from "../src/phoenix/api.js";

const ev = (timestamp: string, symbol: string, fundingPayment: string) => ({ timestamp, symbol, fundingPayment, fundingRatePercentage: "0.001", positionSize: "1", positionSide: "Long" });
const SINCE = Date.parse("2026-11-28T10:30:00Z");

describe("sumFunding", () => {
  it("adds one market's payments at or after the start, and stops paging once it sees older events", () => {
    const page = { events: [ev("2026-11-28T12:00:00Z", "SOL", "-0.05"), ev("2026-11-28T12:00:00Z", "BTC", "-9"), ev("2026-11-28T11:00:00Z", "SOL", "0.02"), ev("2026-11-28T10:00:00Z", "SOL", "-7")], nextCursor: "c1", hasMore: true };
    const r = sumFunding(page, "SOL", SINCE)!;
    expect(r.usd).toBeCloseTo(-0.03, 9);
    expect(r.more).toBe(false);
  });

  it("asks for the next page while every event is still inside the window", () => {
    const r = sumFunding({ events: [ev("2026-11-28T12:00:00Z", "SOL", "-0.05")], nextCursor: "c1", hasMore: true }, "SOL", SINCE)!;
    expect(r).toEqual({ usd: -0.05, more: true, cursor: "c1" });
  });

  it("is null for a shape it doesn't know", () => expect(sumFunding({ rows: [] }, "SOL", SINCE)).toBeNull());
});

describe("fetchFundingSince", () => {
  it("follows the cursor across pages", async () => {
    const urls: string[] = [];
    const pages = [
      { events: [ev("2026-11-28T13:00:00Z", "SOL", "-0.01")], nextCursor: "c 1", hasMore: true },
      { events: [ev("2026-11-28T12:00:00Z", "SOL", "-0.02"), ev("2026-11-28T09:00:00Z", "SOL", "-5")], nextCursor: "c2", hasMore: true },
    ];
    const fetchFn = (async (url: string) => (urls.push(url), new Response(JSON.stringify(pages[urls.length - 1])))) as unknown as typeof fetch;
    expect(await fetchFundingSince("VAULT", "SOL", SINCE, fetchFn)).toBeCloseTo(-0.03, 9);
    expect(urls).toHaveLength(2);
    expect(urls[0]).toMatch(/\/v1\/trader\/VAULT\/funding-history\?limit=100$/);
    expect(urls[1]).toMatch(/&cursor=c%201$/);
  });
});

describe("parsePhoenixMarkets", () => {
  const row = { symbol: "SOL", assetId: 1, marketStatus: "active", marketPubkey: "book", tickSize: 100, baseLotsDecimals: 2, takerFee: 0.0005, makerFee: 0.0001, openInterestCapBaseLots: 1e9, riskFactors: { maintenanceBps: 5000 } };
  it("takes the top tier's leverage, maintenance and largest size", () => {
    const [m] = parsePhoenixMarkets([{ ...row, leverageTiers: [{ maxLeverage: 25, maxSizeBaseLots: 1_000_000 }, { maxLeverage: 10, maxSizeBaseLots: 5_000_000 }] }]);
    expect(m).toMatchObject({ maxLeverage: 25, maintenanceFraction: 0.02, tierMaxLots: 1_000_000 });
  });
  it("leaves the tier size out when the market lists no tiers", () => {
    const [m] = parsePhoenixMarkets([row]);
    expect(m).not.toHaveProperty("tierMaxLots");
  });
});
