import { describe, expect, it } from "vitest";
// @ts-expect-error plain JS module shared with the pages
import { amount, bytes, price, usd } from "../web/fmt.js";

describe("page number formatting", () => {
  it("missing values, zero and negative zero", () => {
    for (const v of [null, undefined, Number.NaN, Number.POSITIVE_INFINITY]) expect(usd(v)).toBe("--");
    expect(usd(0)).toBe("$0.00");
    expect(usd(-0.001)).toBe("-<$0.01");
    expect(usd(-0.0000001 + 0)).not.toMatch(/^-\$0\.00$/);
    expect(amount(0, 100)).toBe("0");
  });

  it("usd abbreviates only when compact", () => {
    expect(usd(1234.5)).toBe("$1,234.50");
    expect(usd(1234.5, { compact: true })).toBe("$1.2K");
    expect(usd(1.52e12, { compact: true })).toBe("$1.5T");
  });

  it("prices never abbreviate and use zero-subscript for tiny ones", () => {
    expect(price(84000)).toBe("$84,000.00");
    expect(price(70.65)).toBe("$70.65");
    expect(price(0.00005835)).toBe("$0.0₄5835");
  });

  it("token amounts take decimals from the price", () => {
    expect(amount(0.49, 100.3)).toBe("0.49");
    expect(amount(-0.4, 150, { signed: true })).toBe("-0.4");
    expect(amount(0.4, 150, { signed: true })).toBe("+0.4");
  });

  it("bytes in decimal units", () => {
    expect(bytes(999)).toBe("999 B");
    expect(bytes(1_570_000)).toBe("1.57 MB");
    expect(bytes(3.1e9)).toBe("3.10 GB");
  });
});
