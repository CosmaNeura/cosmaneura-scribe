type Measurable = { getBoundingClientRect: () => DOMRect | { top: number; bottom: number; height: number } };

/** Parks note review so the sticky save bar does not cover the patient title. */
export function alignNoteReviewEntry(content: ParentNode): void {
  globalThis.scrollTo?.({ top: 0, left: 0, behavior: "instant" });
  const heading = content.querySelector(".provider-note-heading") as Measurable | null;
  const actions = content.querySelector(".provider-note-actions") as Measurable | null;
  if (!heading || !actions || typeof heading.getBoundingClientRect !== "function"
    || typeof actions.getBoundingClientRect !== "function" || typeof globalThis.innerHeight !== "number") return;
  const headingBox = heading.getBoundingClientRect();
  const barBox = actions.getBoundingClientRect();
  const fullyVisible = headingBox.top >= barBox.bottom && headingBox.bottom <= globalThis.innerHeight;
  if (fullyVisible) return;
  const stickyTop = typeof getComputedStyle === "function" ? Number.parseFloat(getComputedStyle(actions as Element).top) || 0 : 0;
  const targetTop = stickyTop + barBox.height + 12;
  const nextTop = Math.max(0, (globalThis.scrollY ?? 0) + headingBox.top - targetTop);
  globalThis.scrollTo?.({ top: nextTop, left: 0, behavior: "instant" });
}
