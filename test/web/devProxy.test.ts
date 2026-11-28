import { describe, expect, it } from "vitest";
import { proxiedOrigin } from "../../web/src/lib/devProxy.js";

describe("dev proxy origin", () => {
  it("only the Vite page's own origin is presented as the bot's", () => {
    expect(proxiedOrigin("http://localhost:5173", "localhost:5173", "http://127.0.0.1:8788")).toBe("http://127.0.0.1:8788");
    expect(proxiedOrigin("http://localhost:3000", "localhost:5173", "http://127.0.0.1:8788")).toBe("http://localhost:3000");
    expect(proxiedOrigin(undefined, "localhost:5173", "http://127.0.0.1:8788")).toBeUndefined();
  });
});
