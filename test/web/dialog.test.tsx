// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import { Dialog } from "../../web/src/components/Dialog.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("Dialog", () => {
  it("re-rendering with a new onClose keeps focus where the user put it", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const view = (n: number) => (
      <Dialog open onClose={() => n} title="t">
        <button type="button">a</button>
        <button type="button" id="b">
          b
        </button>
      </Dialog>
    );
    await act(async () => root.render(view(1)));
    (document.getElementById("b") as HTMLButtonElement).focus();
    await act(async () => root.render(view(2)));
    expect(document.activeElement?.id).toBe("b");
    await act(async () => root.unmount());
  });
});
