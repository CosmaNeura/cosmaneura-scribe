/** @vitest-environment jsdom */
import { webcrypto } from "node:crypto";
import { beforeEach, expect, it, vi } from "vitest";
import {
  fetchNoteSourceRefs, loadNoteSourceRefs, noteSourceRefsPath, parseDraft, parseNoteSourceRefs,
  pendingSave, sha256, sourceRefSectionForTitle, type NoteSourceRefs,
} from "./core-notes";
import { CoreCaptureClient, type AuthorizedCoreRequest, type CoreCaptureScope } from "./core-client";
import { noteSections } from "./note-sections";
import { noteView } from "./note-view";
import { noteSourceMatches } from "./note-source-matches";
import { bindNoteSourceNavigation } from "./note-source-navigation";
import { parseCreatorReview } from "../../../review-ui/src/creator-review-api";
import { BffResponseError } from "../bff/http-client";

const session = "10000000-0000-4000-8000-000000000001";
const working = "20000000-0000-4000-8000-000000000002";
const suffix = "01j" + "0".repeat(23);
const schema = "doctor_note_schema_" + suffix;
const noteId = "visit_note_" + suffix;

beforeEach(() => { vi.stubGlobal("crypto", webcrypto); });

const sample: NoteSourceRefs = {
  version: 1,
  note_id: noteId,
  sections: [
    {
      section: "plan",
      sentences: [
        { text: "Continue supportive care.", turn_ids: ["t0"], status: "supported" },
        { text: "Follow up if symptoms worsen.", turn_ids: ["t1"], status: "quote_fallback" },
        { text: "Review required: confirm this section against the transcript.", turn_ids: [], status: "review_required" },
      ],
    },
    { section: "objective", sentences: [{ text: "Exam deferred.", turn_ids: ["t0"], status: "supported" }] },
    { section: "history", sentences: [] },
  ],
  turns: [
    { turn_id: "t0", speaker: "Clinician", text: "We'll continue supportive care for now." },
    { turn_id: "t1", speaker: "Patient", text: "I'll follow up if this gets worse." },
  ],
};

async function draftFixture(fields: Record<string, string> = { Plan: "Continue supportive care.\nFollow up if symptoms worsen." }) {
  const order = Object.keys(fields);
  const view = parseCreatorReview({ schema_version: "1.0", session_id: session, status: "transcript_ready",
    source: { source_transcript_version: 1, segments: sample.turns.map((turn, index) => ({
      source_segment_id: `30000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
      source_segment_version: 1, speaker_id: working, content: turn.text, source_locale: "en-US",
      speaker_role: turn.speaker === "Patient" ? "patient" : "clinician",
      start_ms: index * 10_000, end_ms: index * 10_000 + 5000 })) },
    working: { source_transcript_version: 1, working_transcript_id: working, working_transcript_version: 1,
      note_ready: true, blockers: [], segments: sample.turns.map((turn, index) => ({
        source_segment_id: `30000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
        source_segment_version: 1, speaker_id: working, content: turn.text, source_locale: "en-US",
        speaker_role: turn.speaker === "Patient" ? "patient" : "clinician", resolution: "english_source" })) },
    review_queue: { schema_version: "1.0", session_id: session, source_transcript_version: 1,
      working_transcript_id: working, working_transcript_version: 1, status: "complete", items: [] } }, session);
  const { reviewedSource } = await import("./core-notes");
  const draft = await parseDraft({
    session_id: session, scribe_source_id: working, source_sha256: "a".repeat(64), schema_ref: schema,
    transcript_ref: "ai_visit_transcript_" + suffix, note_ref: noteId, status: "draft", note_type: "Synthetic SOAP",
    fields, field_order: order, note_sha256: await sha256(JSON.stringify(order.map(key => [key, fields[key]]))),
    created_at: "2026-09-30T12:00:00Z", review_required: true, reviewed_source: reviewedSource(view),
  }, session, schema, reviewedSource(view));
  return { draft, view };
}

it("builds the PR2 agent-scribe path with draft-read query scope", () => {
  const path = noteSourceRefsPath("visit_note/a b", {
    bindingRef: "scribe_capture_binding_" + suffix,
    workspaceId: session,
    sessionId: working,
    requestNonce: "40000000-0000-4000-8000-000000000004",
  });
  expect(path.startsWith("/service/v1/agent/scribe/capture-notes/visit_note%2Fa%20b/source-refs?")).toBe(true);
  expect(path).toContain("binding_ref=scribe_capture_binding_" + suffix);
  expect(path).toContain("workspace_id=" + session);
  expect(path).toContain("expected_session_id=" + working);
  expect(path).toContain("request_nonce=40000000-0000-4000-8000-000000000004");
  expect(path).not.toContain("/api/v1/");
});

it("accepts a valid version-1 source-refs payload and rejects extras or wrong version", () => {
  expect(parseNoteSourceRefs(sample)).toEqual(sample);
  expect(parseNoteSourceRefs({ ...sample, version: 2 })).toBeNull();
  expect(parseNoteSourceRefs({ ...sample, extra: true })).toBeNull();
  expect(parseNoteSourceRefs({ note_id: noteId })).toBeNull();
  expect(parseNoteSourceRefs({
    ...sample,
    sections: [{ section: "subjective", sentences: [{ text: "x", turn_ids: [], status: "supported" }] }],
  })).toBeNull();
});

it("keeps the existing draft parser closed on its exact key set", async () => {
  const { draft } = await draftFixture();
  await expect(parseDraft({ ...draft, source_refs: sample }, session, schema, draft.reviewed_source))
    .rejects.toThrow();
  const save = pendingSave(draft, draft.fields!);
  expect(save.edit.fields).toEqual(draft.fields);
});

it("returns null on 404, transport failure, and bad parse so open/save stay unchanged", async () => {
  const scope = { bindingRef: "scribe_capture_binding_" + suffix, workspaceId: session, sessionId: working };
  await expect(fetchNoteSourceRefs(noteId, {
    scope, get: async () => new Response(null, { status: 404 }),
  })).resolves.toBeNull();
  await expect(fetchNoteSourceRefs(noteId, {
    scope, get: async () => { throw new Error("offline"); },
  })).resolves.toBeNull();
  await expect(fetchNoteSourceRefs(noteId, {
    scope, get: async () => new Response(JSON.stringify({ version: 1 }), {
      status: 200, headers: { "Content-Type": "application/json" },
    }),
  })).resolves.toBeNull();
});

it("returns parsed refs on 200 with the draft-read scoped path", async () => {
  const scope = { bindingRef: "scribe_capture_binding_" + suffix, workspaceId: session, sessionId: working };
  const get = vi.fn(async (path: string) => {
    expect(path.startsWith(`/service/v1/agent/scribe/capture-notes/${encodeURIComponent(noteId)}/source-refs?`)).toBe(true);
    return new Response(JSON.stringify(sample), { status: 200, headers: { "Content-Type": "application/json" } });
  });
  await expect(fetchNoteSourceRefs(noteId, { scope, get })).resolves.toEqual(sample);
  expect(get).toHaveBeenCalledOnce();
});

it("matches Plan/Objective/History titles and skips empty prose sections", () => {
  expect(sourceRefSectionForTitle(sample, "Plan")?.sentences).toHaveLength(3);
  expect(sourceRefSectionForTitle(sample, "P - PLAN")?.section).toBe("plan");
  expect(sourceRefSectionForTitle(sample, "history")).toBeNull();
  expect(sourceRefSectionForTitle(sample, "Subjective")).toBeNull();
});

it("renders today's note HTML when source-refs are absent and still supports open/save fields", async () => {
  const { draft } = await draftFixture();
  const without = noteView(draft, "Synthetic visit", "<p>Authorized conversation</p>");
  const withNull = noteView(draft, "Synthetic visit", "<p>Authorized conversation</p>", false, null);
  expect(without).toBe(withNull);
  expect(without).not.toContain("data-note-source-prose");
  expect(without).not.toContain(">Source<");
  expect(without).toContain('name="note-0"');
  expect(noteSections(draft)).toBe(noteSections(draft, null));
  expect(pendingSave(draft, draft.fields!).edit.fields.Plan).toBe(draft.fields!.Plan);
});

it("shows prose Source taps with exact turn text, quote_fallback, and review_required on 200", async () => {
  const { draft } = await draftFixture({
    Plan: "Continue supportive care.\nFollow up if symptoms worsen.",
    Objective: "Exam deferred.",
  });
  const root = document.createElement("div");
  root.innerHTML = noteView(draft, "Synthetic visit", "<p>Authorized conversation</p>", false, sample);
  expect(root.querySelector("[data-note-source-prose]")).not.toBeNull();
  expect(root.querySelector('blockquote[data-sentence-status="quote_fallback"]')?.textContent)
    .toBe("Follow up if symptoms worsen.");
  expect(root.querySelector("[data-review-required]")?.textContent).toBe("Review required");
  expect(root.querySelector('button[aria-label="Source for: Continue supportive care."]')).not.toBeNull();
  expect(root.querySelector('button[aria-label="Source for: Exam deferred."]')).not.toBeNull();
  // Sections without prose refs keep their textarea content (never blank).
  expect(root.querySelector('textarea[name="note-0"]')?.textContent).toContain("Continue supportive care.");
});

it("toggles Source panels to the exact referenced turn speaker and text", async () => {
  const { draft, view } = await draftFixture();
  const root = document.createElement("div");
  root.innerHTML = noteView(draft, "Synthetic visit", "<div data-transcript-segment></div>", false, sample);
  const nav = bindNoteSourceNavigation(root, {
    current: () => ({ draft, view }),
    revealTranscript: () => undefined,
    returnToNote: () => undefined,
    sourceRefs: sample,
  });
  const source = root.querySelector<HTMLButtonElement>('button[aria-label="Source for: Continue supportive care."]')!;
  const panelId = source.getAttribute("aria-controls")!;
  const panel = [...root.querySelectorAll<HTMLElement>("[data-note-source-panel]")].find(node => node.id === panelId)!;
  expect(panel.hasAttribute("hidden")).toBe(true);
  source.click();
  expect(panel.hasAttribute("hidden")).toBe(false);
  expect(source.getAttribute("aria-expanded")).toBe("true");
  expect(panel.textContent).toContain("Clinician");
  expect(panel.textContent).toContain("We'll continue supportive care for now.");
  source.click();
  expect(panel.hasAttribute("hidden")).toBe(true);
  nav.dispose();
});

it("resolves turn_ids to transcript matches and leaves exact-wording path alone without refs", async () => {
  const { draft, view } = await draftFixture({
    Plan: "We'll continue supportive care for now.",
  });
  expect(noteSourceMatches(draft, view).get("Plan")).toHaveLength(1);
  const withRefs = noteSourceMatches(draft, view, sample).get("Plan") ?? [];
  expect(withRefs.map(match => match.startMs)).toEqual([0, 10_000]);
});

it("never blanks a section without prose refs and keeps textarea save indices", async () => {
  const { draft } = await draftFixture({
    Plan: "Synthetic plan text.",
    Subjective: "Synthetic history text.",
  });
  const html = noteSections(draft, sample);
  expect(html).toContain('name="note-0"');
  expect(html).toContain('name="note-1"');
  expect(html).toContain("Synthetic plan text.");
  expect(html).toContain("Synthetic history text.");
  expect(html).toContain("data-note-source-prose");
  expect(html.match(/data-note-source-prose/gu)).toHaveLength(1);
});

const binding = "scribe_capture_binding_" + suffix;
const scope: CoreCaptureScope = {
  bindingRef: binding, workspaceId: session, appointmentRef: "appointment_" + suffix,
};

function envelope(action: string, receipt: unknown, nonce: string) {
  return {
    contract_version: "1", binding_ref: binding, workspace_id: session, request_nonce: nonce,
    action, receipt, checked_at: "2026-09-30T12:00:00.000Z",
  };
}

function clientFor(handler: AuthorizedCoreRequest): CoreCaptureClient {
  return new CoreCaptureClient(scope, handler, new AbortController().signal);
}

it("loads source refs through client.note source_refs (Option B envelope receipt)", async () => {
  const request = vi.fn(async (path: string, body: Readonly<Record<string, unknown>>) => {
    expect(path).toBe("/service/v1/agent/scribe/capture-notes");
    expect(body.action).toBe("source_refs");
    expect(body.expected_session_id).toBe(session);
    expect(body.schema_ref).toBe(schema);
    return Response.json(envelope("source_refs", { session_id: session, ...sample }, String(body.request_nonce)));
  });
  await expect(loadNoteSourceRefs(clientFor(request), session, schema, noteId)).resolves.toEqual(sample);
  expect(request).toHaveBeenCalledOnce();
});

it("treats 404, transport errors, and bad receipts as no sources", async () => {
  await expect(loadNoteSourceRefs(clientFor(async () => new Response(null, { status: 404 })),
    session, schema, noteId)).resolves.toBeNull();
  await expect(loadNoteSourceRefs(clientFor(async () => { throw new BffResponseError(503, "core_capture_unconfirmed", null); }),
    session, schema, noteId)).resolves.toBeNull();
  await expect(loadNoteSourceRefs(clientFor(async (_path, body) => Response.json(
    envelope("source_refs", { session_id: session, version: 1, note_id: "other_note", sections: [], turns: [] },
      String(body.request_nonce)))), session, schema, noteId)).resolves.toBeNull();
});

it("loadSourceRefs injects Source taps on success and hides them on not-found", async () => {
  const { draft, view } = await draftFixture({
    Plan: "Continue supportive care.\nFollow up if symptoms worsen.",
  });
  const root = document.createElement("div");
  document.body.append(root);
  root.innerHTML = noteView(draft, "Synthetic visit", "<div data-transcript-segment></div>");
  expect(root.querySelector("[data-note-source-prose]")).toBeNull();

  let resolveLoad!: (value: NoteSourceRefs | null) => void;
  const pending = new Promise<NoteSourceRefs | null>(resolve => { resolveLoad = resolve; });
  const nav = bindNoteSourceNavigation(root, {
    current: () => ({ draft, view }),
    revealTranscript: () => undefined,
    returnToNote: () => undefined,
    loadSourceRefs: async () => pending,
  });
  resolveLoad(sample);
  await vi.waitFor(() => {
    expect(root.querySelector("[data-note-source-prose]")).not.toBeNull();
  });
  expect(root.querySelector('button[aria-label="Source for: Continue supportive care."]')).not.toBeNull();
  expect(root.querySelector('textarea[name="note-0"]')?.textContent).toContain("Continue supportive care.");
  nav.dispose();
  root.remove();

  const rootOff = document.createElement("div");
  document.body.append(rootOff);
  rootOff.innerHTML = noteView(draft, "Synthetic visit", "<div data-transcript-segment></div>", false, sample);
  expect(rootOff.querySelector("[data-note-source-prose]")).not.toBeNull();
  let resolveOff!: (value: NoteSourceRefs | null) => void;
  const pendingOff = new Promise<NoteSourceRefs | null>(resolve => { resolveOff = resolve; });
  const navOff = bindNoteSourceNavigation(rootOff, {
    current: () => ({ draft, view }),
    revealTranscript: () => undefined,
    returnToNote: () => undefined,
    sourceRefs: sample,
    loadSourceRefs: async () => pendingOff,
  });
  resolveOff(null);
  await vi.waitFor(() => {
    expect(rootOff.querySelector("[data-note-source-prose]")).toBeNull();
  });
  expect(rootOff.querySelector('button[data-note-source-sentence]')).toBeNull();
  navOff.dispose();
  rootOff.remove();
});
