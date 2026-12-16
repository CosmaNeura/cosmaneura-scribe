import type { CreatorReviewView } from "../../../review-ui/src/creator-review-api";
import { canonical, reviewedSource, sourceRefSectionForTitle, type CoreDraft, type NoteSourceRefs } from "./core-notes";
import { noteSourceMatches, type NoteSourceMatch } from "./note-source-matches";
import { escapeText } from "./visit-list-view";

interface NotePair { readonly draft: CoreDraft; readonly view: CreatorReviewView }
interface Options {
  /** Null immediately after authorization, encounter or displayed note changes. */
  current(): NotePair | null;
  revealTranscript(rememberPosition: boolean): void;
  returnToNote(): void;
  /**
   * Optional source-refs (PR2). When omitted — as today's workspace call does —
   * exact-wording links behave unchanged. When present/loaded, sentence Source
   * taps show the referenced turns' exact speaker + text.
   */
  sourceRefs?: NoteSourceRefs | null;
  /** Async load (Option B `loadNoteSourceRefs`). Null/error → hide Source taps. */
  loadSourceRefs?: (noteId: string, signal: AbortSignal) => Promise<NoteSourceRefs | null>;
}
interface FieldLinks { readonly key: string; readonly field: HTMLTextAreaElement; readonly value: string; readonly container: HTMLElement }

/** Add reading controls beside existing fields; never replace, save or edit them. */
export function bindNoteSourceNavigation(root: HTMLElement, options: Options): { refresh: () => void; dispose: () => void } {
  let bound: NotePair | null = null, identity = "", disposed = false, returning = false;
  let fields: FieldLinks[] = [];
  let loadedRefs: NoteSourceRefs | null = options.sourceRefs ?? null;
  let loadToken = 0;
  let loadAbort: AbortController | null = null;
  const buttons = new Map<HTMLButtonElement, { field: FieldLinks; match: NoteSourceMatch; wording: string; resolution: string; role: string }>();
  const back = document.createElement("button");
  back.type = "button"; back.dataset.noteSourceBack = ""; back.textContent = "Back to note"; back.hidden = true;
  const fingerprint = (pair: NotePair): string => canonical({ note: pair.draft.note_ref, hash: pair.draft.note_sha256,
    sourceHash: pair.draft.source_sha256, schema: pair.draft.schema_ref, session: pair.draft.session_id,
    status: pair.draft.status, scribeSource: pair.draft.scribe_source_id, transcriptRef: pair.draft.transcript_ref, order: pair.draft.field_order,
    draftSource: pair.draft.reviewed_source, transcript: reviewedSource(pair.view) });
  const sourceIdentity = (pair: NotePair): string => canonical({ session: pair.view.session_id, source: reviewedSource(pair.view) });
  let displayedSource = "";
  try { const initial = options.current(); if (initial) displayedSource = sourceIdentity(initial); } catch { /* No valid source was rendered. */ }
  const active = (): boolean => {
    if (disposed || !root.isConnected || !bound) return false;
    const current = options.current();
    try { return !!current && current.draft === bound.draft && current.view === bound.view && fingerprint(current) === identity
      && sourceIdentity(current) === displayedSource; }
    catch { return false; }
  };
  const clear = (): void => {
    for (const item of fields) item.container.remove();
    fields = []; buttons.clear(); back.remove(); returning = false; back.hidden = true;
  };
  const syncField = (item: FieldLinks): void => {
    const enabled = active() && bound!.draft.fields?.[item.key] === item.value
      && root.contains(item.field) && item.field.value === item.value && item.field.defaultValue === item.value;
    item.container.hidden = !enabled;
    for (const button of item.container.querySelectorAll("button")) button.disabled = !enabled;
  };
  const bindExactWording = (pair: NotePair, refs: NoteSourceRefs | null): void => {
    const matches = noteSourceMatches(pair.draft, pair.view, refs);
    for (const [index, key] of (pair.draft.field_order ?? []).entries()) {
      if ([...root.querySelectorAll<HTMLElement>("[data-note-source-prose]")].some(node => node.dataset.section === key)) continue;
      const links = matches.get(key), field = root.querySelector<HTMLTextAreaElement>(`textarea[data-note-field][name="note-${index}"]`);
      const label = field?.closest("label");
      if (!field || !label || !links?.length) continue;
      const container = document.createElement("div"); container.className = "provider-note-source-matches";
      container.setAttribute("aria-label", "Matching transcript wording");
      const item: FieldLinks = { key, field, value: pair.draft.fields![key]!, container };
      for (const match of links) {
        const working = pair.view.working!.segments.find(segment => segment.source_segment_id === match.source_segment_id)!;
        const seconds = Math.floor(match.startMs / 1000), button = document.createElement("button");
        button.type = "button"; button.dataset.noteSourceMatch = "";
        button.textContent = `Check in transcript · ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
        buttons.set(button, { field: item, match, wording: working.content!, resolution: working.resolution, role: working.speaker_role }); container.append(button);
      }
      fields.push(item); label.after(container); syncField(item);
    }
    if (fields.length) root.querySelector(".provider-note-source-toolbar")?.append(back);
  };
  const refresh = (): void => {
    if (disposed) return;
    const pair = options.current();
    let nextIdentity = "";
    // Saving may replace the note in place. A different transcript requires its
    // actual rows to be rendered and a new binding, never just new link buttons.
    try { if (pair && sourceIdentity(pair) === displayedSource) nextIdentity = fingerprint(pair); }
    catch { /* Unavailable lineage gives no reading shortcuts. */ }
    if (pair?.draft === bound?.draft && pair?.view === bound?.view && nextIdentity === identity) return;
    clear(); bound = pair; identity = nextIdentity;
    if (!pair || !identity) return;
    const syncRefs = options.sourceRefs !== undefined ? options.sourceRefs : loadedRefs;
    applySourceProse(root, pair.draft, syncRefs);
    bindExactWording(pair, syncRefs);
    if (!options.loadSourceRefs || !pair.draft.note_ref) return;
    const token = ++loadToken;
    loadAbort?.abort();
    loadAbort = new AbortController();
    const signal = loadAbort.signal;
    void options.loadSourceRefs(pair.draft.note_ref, signal).then(refs => {
      if (disposed || token !== loadToken || signal.aborted || !active()) return;
      loadedRefs = refs;
      // Null/error → no sources: strip any Source taps and keep exact-wording only.
      clear();
      applySourceProse(root, pair.draft, refs);
      bindExactWording(pair, refs);
    }).catch(() => {
      if (disposed || token !== loadToken || signal.aborted || !active()) return;
      loadedRefs = null;
      clear();
      applySourceProse(root, pair.draft, null);
      bindExactWording(pair, null);
    });
  };
  const onInput = (event: Event): void => {
    const item = fields.find(value => value.field === event.target);
    if (item) syncField(item);
  };
  const onFocus = (event: FocusEvent): void => {
    if (event.target instanceof HTMLTextAreaElement && event.target.hasAttribute("data-note-field")) {
      returning = false; back.hidden = true;
    }
  };
  const onClick = (event: MouseEvent): void => {
    const button = event.target instanceof Element ? event.target.closest("button") : null;
    if (!(button instanceof HTMLButtonElement)) return;
    if (button === back) {
      if (!active() || back.hidden) return;
      back.hidden = true; returning = false; options.returnToNote(); return;
    }
    if (button.dataset.workspaceAction === "note-view") { returning = false; back.hidden = true; return; }
    if (button.hasAttribute("data-note-source-sentence") && root.contains(button)) {
      const panelId = button.getAttribute("aria-controls");
      const panel = panelId
        ? [...root.querySelectorAll<HTMLElement>("[data-note-source-panel]")].find(node => node.id === panelId) ?? null
        : null;
      if (!panel) return;
      const open = panel.hasAttribute("hidden");
      panel.toggleAttribute("hidden", !open);
      button.setAttribute("aria-expanded", String(open));
      return;
    }
    const item = buttons.get(button);
    if (!item || !active() || button.disabled || !root.contains(button) || !root.contains(item.field.field)
      || bound!.draft.fields?.[item.field.key] !== item.field.value
      || item.field.field.value !== item.field.value || item.field.field.defaultValue !== item.field.value) return;
    const original = bound!.view.source?.segments.find(segment => segment.source_segment_id === item.match.source_segment_id);
    const working = bound!.view.working?.segments.find(segment => segment.source_segment_id === item.match.source_segment_id);
    if (original?.source_segment_version !== item.match.source_segment_version || original.start_ms !== item.match.startMs
      || working?.source_segment_version !== item.match.source_segment_version || working.content !== item.wording
      || working.resolution !== item.resolution || working.speaker_role !== item.role) return;
    const rows = [...root.querySelectorAll<HTMLElement>("[data-transcript-segment]")]
      .filter(row => row.dataset.transcriptSegment === item.match.source_segment_id);
    if (rows.length !== 1) return;
    const row = rows[0]!;
    options.revealTranscript(!returning); returning = true; back.hidden = false;
    // Reuse the bound transcript search's local input path, not its unguarded
    // generic evidence-button event. This cannot initiate a review or request.
    const input = row.closest("[data-transcript-surface]")?.querySelector<HTMLInputElement>("[data-transcript-search]");
    if (input) { input.value = ""; input.dispatchEvent(new Event("input", { bubbles: true })); }
    const details = row.closest<HTMLDetailsElement>("[data-note-transcript]");
    if (details) details.open = true;
    for (const other of root.querySelectorAll("[data-search-current]")) other.removeAttribute("data-search-current");
    row.dataset.searchCurrent = "true";
    const pane = row.closest<HTMLElement>("[data-note-transcript-scroll]");
    if (pane) {
      // Desktop may have a bounded comparison pane. Mobile uses page flow,
      // so its automatic-height transcript cannot reveal a match via scrollTop.
      root.querySelector(".provider-note-grid")?.scrollIntoView({ block: "nearest", behavior: "auto" });
      if (window.matchMedia("(min-width: 900px)").matches) {
        const editor = item.field.field.closest<HTMLElement>(".provider-note-editor");
        if (editor) centerWithin(editor, item.field.field.closest("label") ?? item.field.field);
      }
      scrollNoteSourceMatch(pane, row);
    } else row.scrollIntoView({ block: "center", behavior: "auto" });
    row.focus({ preventScroll: true });
  };
  root.addEventListener("input", onInput); root.addEventListener("focusin", onFocus); root.addEventListener("click", onClick);
  refresh();
  return { refresh, dispose: () => {
    disposed = true; loadToken += 1; loadAbort?.abort(); loadAbort = null; clear(); bound = null;
    root.removeEventListener("input", onInput); root.removeEventListener("focusin", onFocus); root.removeEventListener("click", onClick);
  } };
}

/** Inject or remove per-sentence Source prose without remounting note fields. */
function applySourceProse(root: HTMLElement, draft: CoreDraft, refs: NoteSourceRefs | null): void {
  for (const node of root.querySelectorAll("[data-note-source-prose]")) node.remove();
  if (!refs) return;
  for (const [index, key] of (draft.field_order ?? []).entries()) {
    const html = sentenceProseHtml(key, refs);
    if (!html) continue;
    const section = root.querySelector(`[data-note-section="${index}"]`);
    const label = section?.querySelector("label");
    if (label) label.insertAdjacentHTML("beforebegin", html);
  }
}

/** Same markup as note-sections sentenceProse; kept here so loadSourceRefs can refresh. */
function sentenceProseHtml(sectionKey: string, refs: NoteSourceRefs): string {
  const section = sourceRefSectionForTitle(refs, sectionKey);
  if (!section) return "";
  const turns = new Map(refs.turns.map(turn => [turn.turn_id, turn]));
  return `<div class="provider-note-source-prose" data-note-source-prose data-section="${escapeText(sectionKey)}"><ul class="provider-note-source-sentences">
    ${section.sentences.map((sentence, index) => {
      const body = sentence.status === "quote_fallback"
        ? `<blockquote data-sentence-status="quote_fallback">${escapeText(sentence.text)}</blockquote>`
        : `<p data-sentence-status="${escapeText(sentence.status)}">${escapeText(sentence.text)}</p>`;
      const review = sentence.status === "review_required"
        ? `<p role="status" data-review-required="">Review required</p>` : "";
      const panelTurns = sentence.turn_ids.flatMap(id => {
        const turn = turns.get(id);
        return turn ? [turn] : [];
      });
      const panel = `<div hidden data-note-source-panel id="note-source-panel-${escapeText(sectionKey)}-${index}">
        ${panelTurns.length ? panelTurns.map(turn => `<figure data-turn-id="${escapeText(turn.turn_id)}"><figcaption>${escapeText(turn.speaker)}</figcaption><blockquote>${escapeText(turn.text)}</blockquote></figure>`).join("")
          : `<p>No source turns available.</p>`}
      </div>`;
      return `<li data-sentence-index="${index}" data-sentence-status="${escapeText(sentence.status)}">${body}${review}
        <div class="provider-note-source-matches"><button type="button" data-note-source-sentence="${index}" data-note-source-section="${escapeText(sectionKey)}" aria-label="Source for: ${escapeText(sentence.text)}" aria-expanded="false" aria-controls="note-source-panel-${escapeText(sectionKey)}-${index}">Source</button></div>
        ${panel}</li>`;
    }).join("")}
  </ul></div>`;
}

function centerWithin(pane: HTMLElement, target: Element): void {
  const item = target.getBoundingClientRect(), viewport = pane.getBoundingClientRect();
  pane.scrollTop += item.top - viewport.top - Math.max(0, (pane.clientHeight - item.height) / 2);
}

/** Keep bounded desktop comparisons in their pane; reveal mobile page-flow matches. */
export function scrollNoteSourceMatch(pane: HTMLElement, target: HTMLElement): void {
  const evidence = pane.closest<HTMLElement>(".provider-note-evidence");
  let candidate: HTMLElement | null = pane;
  while (candidate) {
    const overflow = window.getComputedStyle(candidate).overflowY;
    if (candidate.clientHeight > 0 && candidate.scrollHeight > candidate.clientHeight
      && (overflow === "auto" || overflow === "scroll")) {
      centerWithin(candidate, target); return;
    }
    // Only the actual transcript/evidence comparison may own the scroll.
    if (!evidence || candidate === evidence) break;
    candidate = candidate.parentElement;
  }
  target.scrollIntoView({ block: "center", behavior: "auto" });
}
