import { Surface } from "./test-workspace-surface";
import { afterEach, expect, it, vi } from "vitest";
import { parseCreatorReview } from "../../../review-ui/src/creator-review-api";
import { mountCreatorReview } from "../../../review-ui/src/creator-review-panel";
import type { CreatorReviewOptions } from "../../../review-ui/src/creator-review-panel";
import { mountProviderWorkspace, type AuthorizedProviderEncounter, type ProviderWorkspaceHost, type ProviderEncounter } from "./workspace";
import type { JournalSnapshot } from "./workspace-journal";
import type { AuthorizedCoreRequest } from "./core-client";
import { reviewedSource } from "./core-notes";

// Open-note template gate only. No recorder, audio, sign-in, or live Core.
vi.mock("../capture-app", () => ({}));
vi.mock("../../../review-ui/src/creator-review-panel", () => ({ mountCreatorReview: vi.fn(() => vi.fn()) }));
const mounted = vi.mocked(mountCreatorReview);
const id = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const suffix = "01j" + "0".repeat(23), ref = "appointment_" + suffix;
const schema = "doctor_note_schema_" + suffix;
const other = schema.slice(0, -1) + "1";
const scope = { appointmentRef: ref, bindingRef: "scribe_capture_binding_" + suffix, workspaceId: id(1) };
const encounter: ProviderEncounter = { appointmentRef: ref, title: "Invented visit", detail: "Synthetic fixture", status: "draft_ready" };
const ready = () => parseCreatorReview({ schema_version: "1.0", session_id: id(2), status: "transcript_ready",
  source: { source_transcript_version: 1, segments: [{ source_segment_id: id(3), source_segment_version: 1,
    source_locale: "en-US", speaker_role: "unknown", content: "Invented source.", start_ms: 0, end_ms: 1000 }] },
  working: { source_transcript_version: 1, working_transcript_id: id(4), working_transcript_version: 1,
    note_ready: true, blockers: [], segments: [{ source_segment_id: id(3), source_segment_version: 1,
      resolution: "english_source", content: "Invented source." }] },
  review_queue: { schema_version: "1.0", session_id: id(2), source_transcript_version: 1,
    working_transcript_id: id(4), working_transcript_version: 1, status: "complete", items: [] },
}, id(2));
const saved = (): JournalSnapshot => ({ revision: "1", progress: { admission: null, sessionId: id(2), uploaded: true, pendingSave: null } });

/** Parses the template picker fields Surface omits so this gate can be asserted. */
class NoteSurface extends Surface {
  value = "";
  override get innerHTML() { return super.innerHTML; }
  override set innerHTML(html: string) {
    super.innerHTML = html;
    for (const selector of ["[data-workspace-content]", "[data-workspace-notice]", "[data-workspace-progress]", "[data-workspace-navigation]"]) {
      if (super.querySelector(selector) && !(this.nodes.get(selector) instanceof NoteSurface)) this.nodes.set(selector, new NoteSurface());
    }
    if (html.includes('name="schema"')) {
      const select = new NoteSurface();
      select.value = /<option value="([^"]*)" selected/u.exec(html)?.[1] ?? "";
      this.nodes.set('[name="schema"]', select);
    }
    if (html.includes("data-open-note-hint")) {
      const hint = new NoteSurface();
      hint.hidden = /\bdata-open-note-hint\s+hidden\b/u.test(html);
      this.nodes.set("[data-open-note-hint]", hint);
    }
    const read = this.nodes.get('[data-workspace-action="read"]');
    if (read) {
      const match = /<button\b([^>]*)>/gu;
      for (const button of html.matchAll(match)) {
        if (!button[1]!.includes('data-workspace-action="read"')) continue;
        read.disabled = /\bdisabled\b/u.test(button[1]!);
      }
    }
  }
}

const disposers: (() => Promise<void>)[] = [];
afterEach(async () => { for (const dispose of disposers.splice(0)) await dispose(); vi.unstubAllGlobals(); });

function mount(options: { request?: AuthorizedCoreRequest } = {}) {
  vi.stubGlobal("Element", Surface);
  vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible" }));
  vi.stubGlobal("ResizeObserver", class { observe(): void {} disconnect(): void {} });
  const root = new NoteSurface(), abort = new AbortController();
  const request = vi.fn<AuthorizedCoreRequest>(options.request ?? (async (_path, body) => {
    if (body.action === "templates") {
      return Response.json({ ...body, contract_version: "1", checked_at: new Date().toISOString(), action: "templates",
        receipt: { session_id: id(2), templates: [
          { schema_ref: schema, note_type: "Synthetic SOAP", field_names: ["Plan"] },
          { schema_ref: other, note_type: "Synthetic H&P", field_names: ["Plan"] },
        ] } });
    }
    if (body.action === "template_preference") return new Response(null, { status: 422 });
    if (body.action === "read") {
      const view = ready();
      return Response.json({ ...body, contract_version: "1", checked_at: new Date().toISOString(), action: "read",
        receipt: { session_id: id(2), scribe_source_id: view.working!.working_transcript_id, source_sha256: "a".repeat(64),
          schema_ref: body.schema_ref, transcript_ref: null, note_ref: null, status: "not_prepared", note_type: "Synthetic SOAP",
          fields: null, field_order: null, note_sha256: null, created_at: null, review_required: true,
          reviewed_source: reviewedSource(view) } });
    }
    return Response.json({ ...body, contract_version: "1", checked_at: new Date().toISOString(),
      operation: "creator_review", receipt: ready() });
  }));
  const journal = { load: vi.fn(async () => saved()), save: vi.fn(async (_previous, progress) => ({ revision: "2", progress })) };
  const recorder = vi.fn(async () => { throw new Error("No recorder may be acquired by Open note template gate"); });
  const active: AuthorizedProviderEncounter = { encounter, scope, request, signal: abort.signal, journal,
    openingReview: { scope, receivedAt: Date.now(), view: ready() },
    reviewJournal: () => ({ load: async () => null, save: vi.fn(), clear: vi.fn() }), recorder, openInCore: vi.fn() };
  const host: ProviderWorkspaceHost = { signal: abort.signal,
    listEncounters: vi.fn(async () => [encounter]),
    openEncounter: vi.fn(async () => active), createEncounter: vi.fn() };
  const dispose = mountProviderWorkspace(root as unknown as HTMLElement, host); disposers.push(dispose);
  const content = root.querySelector("[data-workspace-content]")! as NoteSurface;
  const notice = root.querySelector("[data-workspace-notice]")!;
  const click = async (action: string): Promise<void> => {
    await vi.waitFor(() => expect(root.attributes.has("aria-busy")).toBe(false));
    const button = content.querySelector(`[data-workspace-action="${action}"]`) ?? new NoteSurface();
    button.dataset.workspaceAction = action;
    if (action === "open" || action === "open-draft") button.dataset.appointment = ref;
    const event = new Event("click"); Object.defineProperty(event, "target", { value: button });
    root.dispatchEvent(event);
    await vi.waitFor(() => expect(root.attributes.has("aria-busy")).toBe(false));
  };
  return { root, content, notice, request, click, dispose };
}
const lastOptions = (): CreatorReviewOptions => mounted.mock.lastCall![2]!;

it("keeps Open note disabled until a template is picked, blocks early taps, and hides the hint after a choice", async () => {
  const f = mount();
  await f.click("open");
  await lastOptions().continueToNote!(ready());

  const openNote = f.content.querySelector('[data-workspace-action="read"]')!;
  const hint = f.content.querySelector("[data-open-note-hint]")!;
  const select = f.content.querySelector('[name="schema"]') as NoteSurface;
  expect(f.content.innerHTML).toContain("Pick a template first");
  expect(openNote.disabled).toBe(true);
  expect(hint.hidden).toBe(false);

  const before = f.request.mock.calls.length;
  await f.click("read");
  expect(f.request.mock.calls.length).toBe(before);
  expect(f.request.mock.calls.some(([, body]) => body.action === "read")).toBe(false);
  expect(f.notice.textContent).not.toContain("could not be confirmed");
  expect(f.content.innerHTML).not.toContain("could not be confirmed");

  select.value = schema;
  select.dispatchEvent(new Event("change"));
  expect(openNote.disabled).toBe(false);
  expect(hint.hidden).toBe(true);

  await f.click("read");
  expect(f.request.mock.calls.some(([, body]) => body.action === "read" && body.schema_ref === schema)).toBe(true);
  expect(f.notice.textContent).not.toContain("could not be confirmed");
});
