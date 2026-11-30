import { useLayoutEffect, type RefObject } from "react";

/**
 * Grows a textarea with its text, up to its CSS `max-height`. Below that it
 * never shows a scrollbar; past it, it scrolls. Runs whenever `value` changes.
 */
export function useAutoGrow(ref: RefObject<HTMLTextAreaElement | null>, value: string): void {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    const max = parseFloat(getComputedStyle(el).maxHeight) || Infinity;
    const next = Math.min(el.scrollHeight, max);
    el.style.height = `${next}px`;
    el.style.overflowY = el.scrollHeight > max ? "auto" : "hidden";
  }, [ref, value]);
}
