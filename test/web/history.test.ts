import { describe, expect, it } from "vitest";
import { howStopped } from "../../web/src/components/modals/HistoryModal.js";

describe("howStopped", () => {
  it("a grid whose opening order did not fill says so, not Halted", () => {
    expect(howStopped({ stoppedBy: "open-failed", haltReason: "the opening buy of 2.84 SOL did not fill within 3 ticks of the best ask (x): nothing was bought" } as never)).toBe("Opening order did not fill");
  });
});
