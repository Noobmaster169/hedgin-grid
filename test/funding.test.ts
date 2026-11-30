import { describe, expect, it } from "vitest";
import { fetchFundingEvents, fetchMark, fetchMarks, fundingEvents, parseMark, parseMarks, parsePhoenixMarkets } from "../src/phoenix/api.js";

const ev = (timestamp: string, symbol: string, fundingPayment: string) => ({ timestamp, symbol, fundingPayment, fundingRatePercentage: "0.001", positionSize: "1", positionSide: "Long" });
const SINCE = Date.parse("2026-11-28T10:30:00Z");

describe("fundingEvents", () => {
  it("keeps every market's payments at or after the start, with their rate and size, and stops paging once it sees older events", () => {
    const page = { events: [ev("2026-11-28T12:00:00Z", "SOL", "-0.05"), ev("2026-11-28T12:00:00Z", "BTC", "-9"), ev("2026-11-28T11:00:00Z", "SOL", "0.02"), ev("2026-11-28T10:00:00Z", "SOL", "-7")], nextCursor: "c1", hasMore: true };
    const r = fundingEvents(page, SINCE)!;
    expect(r.rows).toEqual([
      { symbol: "SOL", at: Date.parse("2026-11-28T12:00:00Z"), paymentUsd: -0.05, ratePct: 0.001, positionSize: 1 },
      { symbol: "BTC", at: Date.parse("2026-11-28T12:00:00Z"), paymentUsd: -9, ratePct: 0.001, positionSize: 1 },
      { symbol: "SOL", at: Date.parse("2026-11-28T11:00:00Z"), paymentUsd: 0.02, ratePct: 0.001, positionSize: 1 },
    ]);
    expect(r.more).toBe(false);
  });

  it("asks for the next page while every event is still inside the window; a rate or size Phoenix leaves out is null", () => {
    const r = fundingEvents({ events: [{ timestamp: "2026-11-28T12:00:00Z", symbol: "SOL", fundingPayment: "-0.05" }], nextCursor: "c1", hasMore: true }, SINCE)!;
    expect(r).toEqual({ rows: [{ symbol: "SOL", at: Date.parse("2026-11-28T12:00:00Z"), paymentUsd: -0.05, ratePct: null, positionSize: null }], more: true, cursor: "c1" });
  });

  it("is null for a shape it doesn't know", () => expect(fundingEvents({ rows: [] }, SINCE)).toBeNull());
});

describe("fetchFundingEvents", () => {
  it("follows the cursor across pages", async () => {
    const urls: string[] = [];
    const pages = [
      { events: [ev("2026-11-28T13:00:00Z", "SOL", "-0.01")], nextCursor: "c 1", hasMore: true },
      { events: [ev("2026-11-28T12:00:00Z", "BTC", "-0.02"), ev("2026-11-28T09:00:00Z", "SOL", "-5")], nextCursor: "c2", hasMore: true },
    ];
    const fetchFn = (async (url: string) => (urls.push(url), new Response(JSON.stringify(pages[urls.length - 1])))) as unknown as typeof fetch;
    expect((await fetchFundingEvents("VAULT", SINCE, fetchFn)).map((r) => [r.symbol, r.paymentUsd])).toEqual([["SOL", -0.01], ["BTC", -0.02]]);
    expect(urls).toHaveLength(2);
    expect(urls[0]).toMatch(/\/v1\/trader\/VAULT\/funding-history\?limit=100$/);
    expect(urls[1]).toMatch(/&cursor=c%201$/);
  });

  it("throws rather than return part of a history longer than 50 pages", async () => {
    let n = 0;
    const fetchFn = (async () => new Response(JSON.stringify({ events: [ev("2026-11-28T13:00:00Z", "SOL", "-0.01")], nextCursor: `c${++n}`, hasMore: true }))) as unknown as typeof fetch;
    await expect(fetchFundingEvents("VAULT", SINCE, fetchFn)).rejects.toThrow(/longer than 50 pages/);
    expect(n).toBe(50);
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

describe("parseMark", () => {
  // the shape of Phoenix's GET /v1/markets/stats/latest (the page's market stats read the same fields)
  const sample = {
    markets: [
      { symbol: "SOL", mark_price: 137.42, oracle_price: 137.4, prev_day_mark_price: 140.1, day_volume_usd: 1.2e7, open_interest: 52000, current_funding_rate: 0.00001 },
      { symbol: "BTC", mark_price: 91234.5, oracle_price: 91230, prev_day_mark_price: 90000, day_volume_usd: 3e7, open_interest: 120, current_funding_rate: -0.00002 },
    ],
  };

  it("reads one market's mark price", () => {
    expect(parseMark(sample, "SOL")).toBe(137.42);
    expect(parseMark(sample, "BTC")).toBe(91234.5);
  });

  it("is null for a market not listed, a zero mark or a shape it doesn't know", () => {
    expect(parseMark(sample, "ETH")).toBeNull();
    expect(parseMark({ markets: [{ symbol: "SOL", mark_price: 0 }] }, "SOL")).toBeNull();
    expect(parseMark({ data: [] }, "SOL")).toBeNull();
  });

  it("fetchMark reads the stats endpoint and throws when the market has no mark", async () => {
    const urls: string[] = [];
    const fetchFn = (async (url: string) => (urls.push(url), new Response(JSON.stringify(sample)))) as unknown as typeof fetch;
    expect(await fetchMark("SOL", fetchFn)).toBe(137.42);
    expect(urls).toEqual(["https://perp-api.phoenix.trade/v1/markets/stats/latest"]);
    await expect(fetchMark("ETH", fetchFn)).rejects.toThrow(/no mark price for ETH/);
  });

  it("parseMarks reads every market's mark price (a zero one left out); fetchMarks is one call to the stats endpoint and throws on a shape it doesn't know", async () => {
    expect([...parseMarks({ markets: [...sample.markets, { symbol: "ETH", mark_price: 0 }] })!]).toEqual([["SOL", 137.42], ["BTC", 91234.5]]);
    expect(parseMarks({ data: [] })).toBeNull();
    const urls: string[] = [];
    const fetchFn = (async (url: string) => (urls.push(url), new Response(JSON.stringify(sample)))) as unknown as typeof fetch;
    expect(await fetchMarks(fetchFn)).toEqual(new Map([["SOL", 137.42], ["BTC", 91234.5]]));
    expect(urls).toEqual(["https://perp-api.phoenix.trade/v1/markets/stats/latest"]);
    const bad = (async () => new Response(JSON.stringify({ data: [] }))) as unknown as typeof fetch;
    await expect(fetchMarks(bad)).rejects.toThrow(/unexpected shape/);
  });
});
