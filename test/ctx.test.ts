import { describe, expect, it } from "vitest";
import { purposeOf } from "../src/ctx.js";

describe("purposeOf", () => {
  it("a cancel transaction is metered as cancel, every other send as place-order", () => {
    expect(purposeOf("cancel")).toBe("cancel");
    expect(purposeOf("place")).toBe("place-order");
  });

  it("purposeOf maps close", () => {
    expect(purposeOf("close")).toBe("close");
  });
});
