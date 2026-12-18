import { afterEach, expect, it, vi } from "vitest";
import { draftSaveState, noteView } from "./note-view";
import { alignNoteReviewEntry } from "./note-review-entry";
import type { CoreDraft } from "./core-notes";

afterEach(() => { vi.unstubAllGlobals(); });

it("prioritizes clinical display without changing original form indices and escapes patient and note text", () => {
  const value = { note_type: "Example", field_order: ["Plan", "Subjective"], fields: { Plan: "<script>bad</script>", Subjective: "Example" }, reviewed_source: {} } as unknown as CoreDraft;
  const view = noteView(value, "<patient>", "<p>Authorized conversation</p>");
  expect(view.indexOf('data-note-section="1"')).toBeLessThan(view.indexOf('data-note-section="0"'));
  expect(view).toContain('name="note-0" aria-labelledby="note-section-0" rows="2">&lt;script&gt;bad&lt;/script&gt;');
  expect(view).toContain('name="note-1" aria-labelledby="note-section-1" rows="2">Example');
  expect(view).toContain("&lt;patient&gt;"); expect(view).toContain("&lt;script&gt;bad&lt;/script&gt;");
  expect(view).toContain('data-workspace-action="finish-note">Save and review');
  expect(view.match(/data-workspace-action="finish-note"/gu)).toHaveLength(1);
  expect(view.indexOf('data-workspace-action="finish-note"')).toBeLessThan(view.indexOf("<textarea"));
  expect(view).not.toContain('data-workspace-action="save"');
  expect(view).toContain('class="provider-note-evidence" hidden');
  expect(view).toContain('data-note-back data-workspace-action="note-view" aria-pressed="true">Note');
  expect(view).toContain('aria-label="Note tools"');
  expect(view).toContain('class="provider-note-mobile-context">&lt;patient&gt;</p>');
  expect(view).toContain('data-note-save-state role="status" aria-atomic="true">Draft saved');
  expect(view).toContain("Review the note, then save it for the dashboard.");
  // Production CSP is style-src 'self'; note review chrome must stay stylesheet-only.
  expect(view).toContain('class="provider-save-bar provider-note-actions"');
  expect(view).toContain('class="provider-note-heading"');
  expect(view).not.toMatch(/\sstyle\s*=/u);
});

it("resets note-review entry scroll through globalThis.scrollTo and parks a clipped heading", () => {
  const scrollTo = vi.fn();
  vi.stubGlobal("scrollTo", scrollTo);
  vi.stubGlobal("scrollY", 240);
  vi.stubGlobal("innerHeight", 360);
  vi.stubGlobal("getComputedStyle", () => ({ top: "47px" }));
  const heading = { getBoundingClientRect: () => ({ top: 280, bottom: 420, height: 140 }) };
  const actions = { getBoundingClientRect: () => ({ top: 180, bottom: 260, height: 80 }) };
  const content = {
    querySelector: (selector: string) => {
      if (selector === ".provider-note-heading") return heading;
      if (selector === ".provider-note-actions") return actions;
      return null;
    },
  };
  alignNoteReviewEntry(content as unknown as ParentNode);
  expect(scrollTo).toHaveBeenNthCalledWith(1, { top: 0, left: 0, behavior: "instant" });
  expect(scrollTo).toHaveBeenNthCalledWith(2, { top: Math.max(0, 240 + 280 - (47 + 80 + 12)), left: 0, behavior: "instant" });
});

it("keeps note-review entry at the page top when the patient title already fits below the save bar", () => {
  const scrollTo = vi.fn();
  vi.stubGlobal("scrollTo", scrollTo);
  vi.stubGlobal("scrollY", 0);
  vi.stubGlobal("innerHeight", 844);
  const heading = { getBoundingClientRect: () => ({ top: 180, bottom: 220, height: 40 }) };
  const actions = { getBoundingClientRect: () => ({ top: 100, bottom: 160, height: 60 }) };
  const content = {
    querySelector: (selector: string) => {
      if (selector === ".provider-note-heading") return heading;
      if (selector === ".provider-note-actions") return actions;
      return null;
    },
  };
  alignNoteReviewEntry(content as unknown as ParentNode);
  expect(scrollTo).toHaveBeenCalledExactlyOnceWith({ top: 0, left: 0, behavior: "instant" });
});

it("distinguishes draft saving and failed or uncertain saves from acknowledged storage", () => {
  const acknowledged = { pending: false, dirty: false, unconfirmed: false, savedAt: null };
  expect(draftSaveState(acknowledged)).toBe("Draft saved");
  const savedAt = new Date("2026-10-16T10:15:00Z");
  expect(draftSaveState({ ...acknowledged, savedAt })).toBe(`Draft saved at ${savedAt.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`);
  expect(draftSaveState({ ...acknowledged, dirty: true, savedAt })).toBe("Draft saving…");
  expect(draftSaveState({ ...acknowledged, pending: true })).toBe("Draft saving…");
  expect(draftSaveState({ ...acknowledged, dirty: true, unconfirmed: true })).toBe("Draft not saved");
  expect(draftSaveState({ ...acknowledged, pending: true, unconfirmed: true, savedAt })).toBe("Draft save not confirmed");
});

it("offers transcript review without assigning roles or hiding Save, and warns only for observed unassigned speakers", () => {
  const draft = { note_type: "Example", field_order: ["Plan"], fields: { Plan: "Unchanged saved words." }, reviewed_source: {} } as unknown as CoreDraft;
  const before = JSON.stringify(draft);
  for (const unassigned of [false, true]) {
    const html = noteView(draft, "Synthetic visit", "<p>Authorized conversation</p>", unassigned);
    expect(html.match(/data-workspace-action="review"/gu)).toHaveLength(1);
    expect(html).toContain('data-workspace-action="review">Speakers');
    expect(html).toContain('data-workspace-action="finish-note">Save and review');
    expect(html.includes("Use Speakers to identify the patient and clinician.")).toBe(unassigned);
    expect(html).not.toContain('name="role"');
    expect(html).toContain("corrections keep the original transcript and saved notes.");
  }
  expect(JSON.stringify(draft)).toBe(before);
});
