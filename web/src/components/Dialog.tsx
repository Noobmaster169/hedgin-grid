import { type ReactNode, useEffect, useRef } from "react";

// callers pass a fresh onClose on every render; the effect must not re-run (and steal focus) for that

/** One modal for every detail view: Esc and a backdrop click close it, focus stays inside while open. */
export function Dialog({ open, onClose, title, children, wide = false }: { open: boolean; onClose(): void; title: string; children: ReactNode; wide?: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    if (!open) return;
    const before = document.activeElement as HTMLElement | null;
    const focusables = () => [...(box.current?.querySelectorAll<HTMLElement>("button, input, select, a[href], [tabindex]:not([tabindex='-1'])") ?? [])].filter((x) => !x.hasAttribute("disabled"));
    // an [autofocus] field (the market search) gets focus; otherwise the dialog itself, not its × button
    (box.current?.querySelector<HTMLElement>("[autofocus]") ?? box.current)?.focus();
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeRef.current();
      if (e.key !== "Tab") return;
      const f = focusables();
      if (!f.length) return;
      const first = f[0]!;
      const last = f[f.length - 1]!;
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("keydown", key);
      before?.focus();
    };
  }, [open]);
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/60 p-4 pt-[10vh] backdrop-blur-[2px]" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={box} role="dialog" aria-modal="true" aria-label={title} tabIndex={-1} className={`flex max-h-[80vh] w-full flex-col rounded-2xl outline-none border border-border bg-surface shadow-2xl ${wide ? "max-w-3xl" : "max-w-md"}`}>
        <div className="flex items-center justify-between border-b border-border px-5 py-3">
          <h2 className="text-[13px] font-semibold tracking-wide">{title}</h2>
          <button type="button" onClick={onClose} aria-label="Close" className="rounded-md px-2 text-lg leading-none text-muted hover:text-foreground">
            ×
          </button>
        </div>
        <div className="min-h-0 overflow-auto px-5 py-4">{children}</div>
      </div>
    </div>
  );
}
