import "./provider/private-note-editor";
import { LitElement, html, type TemplateResult } from "lit";
import { Capacitor } from "@capacitor/core";
import "./native/ios-input-meter";
import "./native/desktop-input-meter";
import { IOSPCM } from "./native/capacitor-pcm";
import { isMicrophoneInput, microphoneInputs, type MicrophoneInput } from "./native/microphone-input";

import { HttpCaptureBff } from "./bff/http-client";
import { BffCaptureQueueTransport } from "./bff/queue-transport";
import { HttpCiphertextUploadTarget } from "./bff/upload-target";
import {
  type CaptureSource,
} from "./capture";
import { createCaptureSource } from "./capture-source-factory";
import { beginWorkflowTiming, type WorkflowTimingOutcome } from "./provider/workflow-timing";
import { beginRecordReadyTiming, startWithRecordReadyTiming, type RecordReadyTiming } from "./provider/record-ready-timing";
import {
  CaptureFlowController,
  EncryptedIndexedDbFlowStore,
  acquireCaptureFlowLock,
  type CaptureFlowSnapshot,
  type ReleaseCaptureFlowLock,
} from "./flow";
import { CaptureQueue } from "./queue";
import { EncryptedIndexedDbQueueStorage } from "./storage";
import { bootstrapCapturePreview } from "./preview/bootstrap";
import { HttpCreatorReviewApi } from "../../review-ui/src/creator-review-api";
import { mountCreatorReview } from "../../review-ui/src/creator-review-panel";
import { isUuid } from "../../review-ui/src/contracts";
import type { ProviderCaptureBinding, ProviderRecorderController, ProviderRecorderSnapshot } from "./provider-binding";

const SYNTHETIC_ENCOUNTER = Object.freeze({
  appointmentId: "synthetic-appointment",
  practitionerId: "synthetic-practitioner",
  patientId: "synthetic-patient",
  participantRegions: ["US-NY"],
});

export class CaptureApp extends LitElement {
  #provider: ProviderCaptureBinding | undefined;
  #providerClosed = false;
  #desktopRecordActionConsumed = false;
  #pendingProviderActionSignal: AbortSignal | undefined;
  #providerCloseStatus: "closing" | "closed" | "unconfirmed" = "closing";
  #disposeReview: (() => void) | undefined;
  #continueAfterFinish = false;
  #busy = false;
  #stopping = false;
  #cancelledStart = false;
  #showingChooser = false;
  #chooserUnavailable = false;
  #meetingWindowPickerOpen = false;
  #startupStartedAt: number | undefined;
  #startupTimer: ReturnType<typeof setInterval> | undefined;
  #startupSeconds = 0;
  #microphoneInput: MicrophoneInput = "built_in";
  #microphoneError = false;
  #consented = false;
  #controller: CaptureFlowController | undefined;
  #sourceKind: CaptureSource["kind"] = "synthetic";
  #flowStore: EncryptedIndexedDbFlowStore | undefined;
  #queueStorage: EncryptedIndexedDbQueueStorage | undefined;
  #releaseCaptureFlowLock: ReleaseCaptureFlowLock | undefined;
  #snapshot: ProviderRecorderSnapshot = {
    state: "idle",
    statusCode: "synthetic_preview_idle",
    sessionId: null,
    recordedChunks: 0,
    queuedChunks: 0,
    elapsedSeconds: 0,
    remainingBudgetSeconds: null,
    remainingAuthoritySeconds: null,
    transcriptionStatus: null,
    transcript: null,
  };
  #unsubscribe: (() => void) | undefined;
  readonly #preparationWaiters = new Set<() => void>();

  /** Bind once, before mounting. Default preview startup never supplies this. */
  public bindProvider(binding: ProviderCaptureBinding): void {
    if (this.isConnected || this.#provider || this.#providerClosed || !isUuid(binding.sessionId)
      || binding.signal.aborted || binding.controller.snapshot.sessionId !== binding.sessionId) {
      throw new Error("Provider recording is unavailable.");
    }
    this.#provider = binding;
    this.#snapshot = binding.controller.snapshot;
    this.#sourceKind = binding.sourceKind;
    binding.signal.addEventListener("abort", this.#closeProvider, { once: true });
  }

  /** One explicit Record action may start only this empty prepared visit. */
  public async startFromProviderAction(input: MicrophoneInput, desktopAudio?: "microphone" | "meeting", desktopRecordAction?: "microphone" | "meeting", actionSignal?: AbortSignal, meetingWindowId?: string, readyTiming?: RecordReadyTiming): Promise<void> {
    if (desktopRecordAction !== undefined) {
      if (this.#desktopRecordActionConsumed) return;
      this.#desktopRecordActionConsumed = true; // Never replay this action after any await or failure.
    }
    if (actionSignal) { this.#pendingProviderActionSignal = actionSignal; this.requestUpdate(); }
    try { await this.#continueProviderAction(input, desktopAudio, desktopRecordAction !== undefined, actionSignal, meetingWindowId, readyTiming); }
    finally {
      readyTiming?.cancel();
      if (this.#pendingProviderActionSignal === actionSignal) { this.#pendingProviderActionSignal = undefined; this.requestUpdate(); }
    }
  }

  async #continueProviderAction(input: MicrophoneInput, desktopAudio: "microphone" | "meeting" | undefined, recordDesktop: boolean, actionSignal?: AbortSignal, meetingWindowId?: string, readyTiming?: RecordReadyTiming): Promise<void> {
    const binding = this.#provider;
    if (!binding || !isMicrophoneInput(input) || actionSignal?.aborted) return;
    if (recordDesktop && (!desktopAudio || binding.captureMode !== "desktop_meeting"
      || !binding.controller.selectDesktopAudio || !this.#snapshot.desktop)) return;
    if (this.#snapshot.desktop?.phase === "preparing") {
      await new Promise<void>(resolve => {
        let settled = false, unsubscribe = (): void => undefined;
        const finish = (): void => {
          if (settled) return;
          settled = true; unsubscribe(); actionSignal?.removeEventListener("abort", finish); this.#preparationWaiters.delete(finish); resolve();
        };
        this.#preparationWaiters.add(finish);
        actionSignal?.addEventListener("abort", finish, { once: true });
        unsubscribe = binding.controller.subscribe(snapshot => {
          if (snapshot.desktop?.phase !== "preparing" || this.#providerClosed || binding.signal.aborted) finish();
        });
        if (settled) unsubscribe();
      });
    }
    const current = (): boolean => this.isConnected && this.#provider === binding && !this.#providerClosed
      && !binding.signal.aborted && !actionSignal?.aborted && this.#snapshot.state === "ready"
      && (!this.#snapshot.desktop || ["ready", "permission_required"].includes(this.#snapshot.desktop.phase));
    if (!current() || this.#busy || this.#stopping) return;
    if (desktopAudio && binding.controller.selectDesktopAudio) {
      this.#busy = true; this.requestUpdate();
      try { await binding.controller.selectDesktopAudio(desktopAudio); }
      finally { this.#busy = false; this.requestUpdate(); }
      if (!current()) return;
    }
    if (this.#snapshot.desktop && this.#snapshot.desktop.phase !== "ready") return;
    if (binding.captureMode === "desktop_meeting" || this.#snapshot.desktop) {
      if (!recordDesktop) return; // Reopening and recovery never replay recording intent.
      if (desktopAudio === "meeting") {
        if (!meetingWindowId || !binding.controller.selectMeetingWindow
          || !this.#snapshot.desktop?.meetingWindows?.windows.some(row => row.id === meetingWindowId)) return;
        // Start confirms the current choice; only a provider's Change action
        // turns an automatic recommendation into an explicit window selection.
        if (this.#snapshot.desktop.meetingWindows?.selectedId !== meetingWindowId) await binding.controller.selectMeetingWindow(meetingWindowId);
      }
      const emptyPreparedVisit = (): boolean => {
        if (!current() || this.#stopping) return false;
        const snapshot = binding.controller.snapshot;
        // queuedChunks includes empty slots reserved during fresh preparation.
        // Recorded audio is represented by the accepted chunk count/coverage;
        // reservations alone must not discard the explicit consent-and-record action.
        return snapshot.sessionId === binding.sessionId && snapshot.state === "ready"
          && snapshot.desktop?.phase === "ready" && snapshot.desktop.audioMode === desktopAudio
          && (desktopAudio !== "meeting" || snapshot.desktop.meetingWindows?.selectedId === meetingWindowId)
          && snapshot.desktop.coverage === "not_started" && snapshot.recordedChunks === 0
          && snapshot.elapsedSeconds === 0;
      };
      if (emptyPreparedVisit()) await this.#recordWithGuard(emptyPreparedVisit, readyTiming, actionSignal);
      return;
    }
    if (recordDesktop) return;
    this.#microphoneInput = input;
    await this.#recordWithGuard(actionSignal ? current : undefined, readyTiming, actionSignal);
  }

  protected override createRenderRoot(): HTMLElement {
    return this;
  }

  readonly #onWindowResize = (): void => { this.requestUpdate(); };

  public override connectedCallback(): void {
    super.connectedCallback();
    window.addEventListener("resize", this.#onWindowResize);
  }

  public override disconnectedCallback(): void {
    window.removeEventListener("resize", this.#onWindowResize);
    this.#clearStartupProgress();
    if (this.#provider) this.#closeProvider();
    this.#unsubscribe?.();
    this.#flowStore?.close();
    this.#queueStorage?.close();
    void this.#releaseCaptureFlowLock?.();
    this.#releaseCaptureFlowLock = undefined;
    super.disconnectedCallback();
  }

  protected override firstUpdated(): void {
    if (this.#providerClosed) return;
    if (this.#provider) {
      this.#unsubscribe = this.#provider.controller.subscribe((snapshot) => {
        if (snapshot.sessionId !== this.#provider?.sessionId) { this.#closeProvider(); return; }
        this.#snapshot = snapshot;
        if (snapshot.desktop?.phase === "recording") this.#meetingWindowPickerOpen = false;
        this.requestUpdate();
      });
      if (this.#providerClosed) { this.#unsubscribe(); return; }
      this.#syncReview();
      // Keep upload recovery in this view, including its busy guard and fixed
      // controller status, instead of failing the already-open encounter.
      if (this.#provider?.resumePendingUpload && this.#snapshot.state === "uploading"
        && (!this.#snapshot.desktop || this.#snapshot.desktop.phase === "stopped")) {
        void this.#run(async () => this.#provider!.resumePendingUpload!());
      }
      return;
    }
    void this.#run(async () => {
      await bootstrapCapturePreview();
      this.#releaseCaptureFlowLock = await acquireCaptureFlowLock();
      const controller = await this.#getController();
      const restored = await controller.restore();
      if (
        restored &&
        (controller.snapshot.state === "uploading" ||
          controller.snapshot.state === "processing")
      ) {
        await controller.resumePendingWork();
      }
    });
  }

  protected override updated(): void { this.#syncReview(); this.#syncStartupProgress(); }

  #isStarting(): boolean {
    return this.#snapshot.desktop?.phase === "starting" || this.#snapshot.native?.phase === "starting"
      || this.#snapshot.statusCode === "capture_starting" || this.#busy && this.#snapshot.state === "ready"
        && (!this.#snapshot.desktop || this.#snapshot.desktop.phase === "ready");
  }

  #clearStartupProgress(): void {
    clearInterval(this.#startupTimer); this.#startupTimer = undefined;
    this.#startupStartedAt = undefined; this.#startupSeconds = 0;
  }

  #syncStartupProgress(): void {
    if (!this.#provider || this.#providerClosed || !this.#isStarting() || this.#stopping) {
      this.#clearStartupProgress(); return;
    }
    if (this.#startupTimer !== undefined) return;
    this.#startupStartedAt = performance.now();
    this.#startupTimer = setInterval(() => {
      this.#startupSeconds = Math.floor((performance.now() - this.#startupStartedAt!) / 1000);
      this.requestUpdate();
    }, 1000);
  }

  #syncReview(): void {
    const binding = this.#provider;
    if (!binding || this.#providerClosed) return;
    const root = this.querySelector<HTMLElement>("[data-provider-review]");
    const available = ["processing", "complete"].includes(this.#snapshot.state);
    if (!available || root === null) {
      this.#disposeReview?.();
      this.#disposeReview = undefined;
    } else if (!this.#disposeReview) {
      this.#disposeReview = mountCreatorReview(root,
        new HttpCreatorReviewApi(binding.sessionId, binding.authorizedRequest), {
          continueAfterFinish: this.#continueAfterFinish,
          journal: binding.journal,
          ...(binding.speakerNameSuggestions ? { speakerNameSuggestions: binding.speakerNameSuggestions } : {}),
          ...(binding.editJournal ? { editJournal: binding.editJournal } : {}),
          ...(binding.playPassage ? { playPassage: binding.playPassage } : {}),
          ...(binding.continueToNote ? { continueToNote: binding.continueToNote } : {}),
          ...(binding.prepareNoteOpening ? { prepareNoteOpening: binding.prepareNoteOpening } : {}),
        });
    }
  }

  readonly #closeProvider = (): void => {
    if (this.#providerClosed) return;
    this.#providerClosed = true;
    for (const finish of this.#preparationWaiters) finish();
    this.#clearStartupProgress();
    this.#unsubscribe?.();
    this.#disposeReview?.();
    this.#disposeReview = undefined;
    const binding = this.#provider;
    this.#provider = undefined;
    this.#controller = undefined;
    binding?.signal.removeEventListener("abort", this.#closeProvider);
    // Clear protected DOM synchronously; late recorder/API replies cannot restore it.
    this.querySelector(".shell")?.setAttribute("hidden", "");
    this.#snapshot = { ...this.#snapshot, sessionId: null, transcript: null, transcriptionStatus: null };
    this.requestUpdate();
    if (binding) void Promise.resolve().then(() => binding.deactivate()).then(() => {
      this.#providerCloseStatus = "closed";
      this.requestUpdate();
    }, () => {
      this.#providerCloseStatus = "unconfirmed";
      this.requestUpdate();
    });
  };

  protected override render(): TemplateResult {
    if (this.#providerClosed) return html`<p role="status">${this.#providerCloseStatus === "closing"
      ? "Closing recording…"
      : this.#providerCloseStatus === "unconfirmed"
        ? "Recording stop could not be confirmed. Stop recording in the native app before continuing."
        : "Recording closed. Return to your authorized encounters to continue."}</p>`;
    const provider = this.#provider;
    const captureFinished = provider && ["processing", "complete"].includes(this.#snapshot.state);
    const nativeProvider = provider?.captureMode === "native_microphone";
    const desktopProvider = provider?.captureMode === "desktop_meeting";
    // Native microphone capture owns the meter; do not require Capacitor platform
    // detection so synthetic native fixtures and hosted iOS share the same gate.
    const showInputMeter = this.#snapshot.state === "recording" && !this.#stopping
      && nativeProvider;
    return html`
      <div class=${nativeProvider ? "shell provider-native-capture" : desktopProvider
        ? `shell provider-desktop-capture${this.#isDesktopCompact() ? " provider-desktop-compact" : ""}` : "shell"}>
        <header ?hidden=${!!provider}>
          <span class="brand">${provider ? "Cosmaneura Scribe" : "Cosmaneura Capture"}</span>
          <span class="status" data-testid=${provider ? "provider-recording" : "synthetic-only"}>
            ${provider ? "Your recording" : this.#sourceKind === "microphone"
              ? "Synthetic data · Microphone test"
              : "Synthetic data · Silent source"}
          </span>
        </header>
        <main>
          <p class="eyebrow">${provider ? "Record · Review · Prepare note" : "Phase 3 foreground flow"}</p>
          <h1 ?hidden=${!!provider && !captureFinished}>${captureFinished ? "Recording saved" : nativeProvider || desktopProvider ? "Visit recording" : provider ? "Your encounter recording" : "Consented recording, safely staged"}</h1>
          <p class="intro" ?hidden=${(nativeProvider || desktopProvider) && !captureFinished}>
            ${captureFinished ? "Your recording is saved. The visit note can be prepared once its conversation is ready."
              : provider ? "Record this consented encounter, then review its transcript before preparing your note."
              : this.#sourceKind === "microphone"
              ? "This preview uses synthetic identifiers with an explicitly enabled foreground microphone test adapter."
              : "This preview uses synthetic identifiers and a silent generated source; microphone access is disabled by default."}
            ${provider ? "" : "It never connects to a patient, Scribe, Azure Speech, or a clinical tenant."}
          </p>

          ${captureFinished ? html`<button class="primary" data-workspace-action="encounters">Back to today’s patients</button>`
            : provider ? "" : html`
          <section class="flow-card" aria-labelledby="consent-title">
            <div>
              <p class="step">Step 1</p>
              <h2 id="consent-title">Confirm consent</h2>
              <p>
                All parties must consent. The visit is recorded and transcribed into draft clinical
                documentation. Recording can be stopped at any time.
              </p>
            </div>
            <label class="consent-control">
              <input
                data-testid="consent-checkbox"
                type="checkbox"
                .checked=${this.#consented}
                ?disabled=${this.#snapshot.state !== "idle" || this.#busy}
                @change=${this.#onConsentChange}
              />
              <span>All parties have consented to this synthetic preview.</span>
            </label>
            <button
              data-testid="begin-session"
              class="primary"
              ?disabled=${!this.#consented || this.#snapshot.state !== "idle" || this.#busy}
              @click=${this.#prepare}
            >
              Prepare secure session
            </button>
          </section>`}

          ${captureFinished ? "" : html`<section class="flow-card recorder" aria-label="Recording controls">
            <div ?hidden=${desktopProvider || nativeProvider}>
              ${provider ? "" : html`<p class="step">Step 2</p>`}
              <h2 id="record-title">${nativeProvider ? "Microphone" : "Record"}</h2>
              <p>
                ${provider?.captureMode === "desktop_meeting"
                  ? this.#snapshot.desktop?.audioMode === "microphone" ? "Records this Mac’s microphone only. Keep both voices audible in the room or use speakerphone. Encrypted audio is saved and uploaded as you record."
                    : "Records your microphone and the selected application’s audio. Chrome may include audio from other tabs and windows. Close unrelated audio before recording. Encrypted audio uploads as you record."
                  : nativeProvider ? "Audio is saved on this iPhone until upload is confirmed."
                  : provider ? "Keep this app in the foreground while recording. Start and stop deliberately."
                  : this.#sourceKind === "microphone"
                  ? "The foreground microphone test adapter is explicitly enabled for synthetic test data."
                  : "Microphone capture is disabled; the button emits valid silent WAV chunks."}
                ${provider ? "" : "The initial server-authorized recording window is fixed and is not renewed in this preview."}
              </p>
            </div>
            ${provider?.encounterLabel ? html`<div class="recording-patient" aria-label="Current visit">
              <strong>${provider.encounterLabel}</strong>
              <span>${provider.languageMode === "english_spanish" ? "Spanish and English · note in English" : "English"} · ${provider.visitLabel ?? (desktopProvider ? "Video visit" : "In-person visit")}</span>
            </div>` : ""}
            ${nativeProvider ? html`<div class="native-recording-essential">
              ${this.#renderProviderProgress()}
              ${this.#renderRecordingActions()}
            </div>` : desktopProvider ? this.#renderProviderProgress() : ""}
            ${desktopProvider && this.#snapshot.desktop?.phase === "recording" && !this.#stopping
              ? html`<scribe-desktop-input-meter .signal=${this.#snapshot.desktop.inputSignal} .microphoneOnly=${this.#snapshot.desktop.audioMode === "microphone"}></scribe-desktop-input-meter>` : ""}
            ${showInputMeter
              ? html`<scribe-ios-input-meter .readSignal=${provider?.controller.getCaptureSignal}></scribe-ios-input-meter>` : ""}
            ${provider?.controller.selectAudioInput && this.#snapshot.inputDevices?.length ? html`<button class="provider-text-link" data-testid="change-audio"
              ?disabled=${this.#busy || this.#stopping || !["ready", "recording", "paused"].includes(this.#snapshot.state)}
              @click=${() => this.querySelector<HTMLDialogElement>("[data-active-audio]")?.showModal()}>${this.#snapshot.inputDevices.find(row => row.id === this.#snapshot.selectedInputId)?.label ?? "Microphone"} · Change audio</button>
              <dialog data-active-audio class="provider-audio-dialog"><h2>Change microphone</h2><label>Microphone<select data-testid="active-microphone" @change=${this.#changeAudioInput}
                ?disabled=${this.#busy || this.#stopping}>
                ${this.#snapshot.inputDevices.map(row => html`<option value=${row.id} ?selected=${row.id === this.#snapshot.selectedInputId}>${row.label}</option>`)}
              </select></label><p>Changing microphone briefly pauses capture. Earlier saved audio stays with this visit.</p>
              <button type="button" ?disabled=${this.#busy} @click=${() => this.querySelector<HTMLDialogElement>("[data-active-audio]")?.close()}>Done</button></dialog>` : ""}
            ${!provider?.controller.selectAudioInput && this.#isNativeIPhone() && (!nativeProvider || ["ready", "paused"].includes(this.#snapshot.state)) ? html`<label>Microphone
              <select data-testid="microphone-input" .value=${this.#microphoneInput}
                ?disabled=${this.#busy || this.#stopping || !["ready", "paused"].includes(this.#snapshot.state)}
                @change=${this.#changeMicrophone}>
                ${microphoneInputs.map(input => html`<option value=${input.value}>${input.label}</option>`)}
              </select>
              <small>${microphoneInputs.find(input => input.value === this.#microphoneInput)?.help}</small>
            </label>` : ""}
            ${this.#microphoneError ? html`<p role="alert">Microphone choice could not be confirmed. Stop any other recording, then retry.</p>` : ""}
            ${desktopProvider && provider.controller.selectDesktopAudio && this.#snapshot.recordedChunks === 0
              && this.#snapshot.elapsedSeconds === 0 && !this.#isStarting() && ["preparing", "ready", "permission_required"].includes(this.#snapshot.desktop?.phase ?? "")
              ? html`<details class="recording-source-choice"><summary>Change source
                <span>${this.#snapshot.desktop?.audioMode === "microphone" ? "Microphone only"
                  : this.#snapshot.desktop?.audioMode === "meeting" ? "Microphone + meeting audio" : "Source not confirmed"}</span></summary>
                <label>Record audio from<select data-testid="desktop-audio-mode"
                .value=${this.#snapshot.desktop?.audioMode ?? "meeting"} ?disabled=${this.#busy || this.#stopping || this.#snapshot.desktop?.phase === "preparing"}
                @change=${this.#changeDesktopAudio}><option value="microphone">Microphone only · in the room or speakerphone</option>
                <option value="meeting">Microphone + Zoom or Chrome audio</option></select></label></details>` : ""}
            ${desktopProvider && this.#snapshot.desktop?.audioMode === "meeting" && this.#snapshot.desktop.meetingWindows
              && !this.#isStarting() && ["preparing", "ready", "permission_required", "interrupted", "stopped"].includes(this.#snapshot.desktop.phase)
              ? this.#renderMeetingWindowSelection() : ""}
            ${nativeProvider ? "" : this.#renderRecordingActions()}
            ${this.#chooserUnavailable && this.#snapshot.statusCode === "capture_window_selection_pending"
              ? html`<p class="recording-recovery" role="alert">The chooser is still opening or could not come forward. Try Show window chooser again, or Cancel start.</p>` : ""}
            ${provider?.privateNotes ? html`<scribe-private-note .port=${provider.privateNotes}></scribe-private-note>` : ""}
            ${nativeProvider ? html`<details class="recording-source-help">
              <summary>Recording details</summary>
              <p>Audio is saved on this iPhone until upload is confirmed.</p>
            </details>` : ""}
          </section>`}

          ${provider ? (captureFinished || desktopProvider || nativeProvider ? "" : this.#renderProviderProgress()) : html`<section class="flow-card" aria-labelledby="status-title">
            <div>
              <p class="step">Step 3</p>
              <h2 id="status-title">Status</h2>
            </div>
            <dl>
              <dt>Flow</dt>
              <dd data-testid="flow-status">${displayFlowState(this.#snapshot.state)}</dd>
              <dt>Recorded chunks</dt>
              <dd>${this.#snapshot.recordedChunks}</dd>
              <dt>Elapsed</dt>
              <dd>${formatDuration(this.#snapshot.elapsedSeconds)}</dd>
              <dt>Remaining server budget</dt>
              <dd data-testid="remaining-budget">
                ${this.#snapshot.remainingBudgetSeconds === null
                  ? "not loaded"
                  : formatDuration(this.#snapshot.remainingBudgetSeconds)}
              </dd>
              <dt>Current authorized recording window</dt>
              <dd data-testid="authority-window">
                ${this.#snapshot.remainingAuthoritySeconds === null
                  ? "not loaded"
                  : formatDuration(this.#snapshot.remainingAuthoritySeconds)}
              </dd>
              <dt>Reserved queue window</dt>
              <dd data-testid="queue-status">${queueStatus(this.#snapshot)}</dd>
              <dt>Transcription</dt>
              <dd data-testid="transcript-status">
                ${displayTranscriptionStatus(this.#snapshot)}
              </dd>
            </dl>
            ${this.#snapshot.remainingBudgetSeconds !== null &&
            this.#snapshot.remainingBudgetSeconds <= 300
              ? html`<p class="budget-warning">Recording budget is nearly exhausted.</p>`
              : ""}
            ${this.#snapshot.remainingAuthoritySeconds !== null &&
            this.#snapshot.remainingAuthoritySeconds <= 300
              ? html`<p class="budget-warning">
                  The current recording authorization window expires soon. Finish recording before
                  it closes.
                </p>`
              : ""}
            ${!provider && this.#snapshot.state === "processing"
              ? html`
                  <button
                    data-testid="refresh-status"
                    class="secondary"
                    ?disabled=${this.#busy}
                    @click=${this.#refreshStatus}
                  >
                    Refresh synthetic status
                  </button>
                `
              : ""}
            ${provider ? "" : this.#renderTranscript()}
          </section>`}

          ${provider && this.#snapshot.desktop ? html`<details data-testid="desktop-coverage"
            ?open=${this.#snapshot.desktop.coverage === "incomplete"}>
            <summary>${this.#snapshot.desktop.coverage === "incomplete" ? "Check recording coverage" : "Recording details"}</summary>
            <p role="status">
            ${this.#snapshot.desktop.coverage === "incomplete"
              ? "Recording coverage is incomplete. Review the retained audio and transcript for missing speech."
              : this.#snapshot.desktop.coverage === "aligned" ? this.#snapshot.desktop.audioMode === "microphone" ? "Microphone audio is being captured." : "Microphone and application audio are aligned."
              : this.#snapshot.desktop.coverage === "complete" ? this.#snapshot.desktop.audioMode === "microphone" ? "Microphone recording saved." : "Recording retained the interval covered by microphone and application audio."
              : this.#snapshot.desktop.phase === "starting" ? "Recording is not confirmed yet."
              : ["stopping", "stop_unconfirmed", "interrupted"].includes(this.#snapshot.desktop.phase)
                ? "Recording status is being confirmed."
              : this.#snapshot.desktop.phase === "stopped" ? "No complete recording interval is confirmed."
              : "Recording has not started."}
            ${this.#snapshot.desktop.trimmedStartMs > 0 ? ` The first ${this.#snapshot.desktop.trimmedStartMs} ms before both sources were available was excluded.` : ""}
            ${(this.#snapshot.desktop.trimmedEndMs ?? 0) > 0 ? ` The final ${this.#snapshot.desktop.trimmedEndMs} ms without both sources was excluded.` : ""}
          </p><p>${this.#snapshot.desktop.audioMode === "microphone"
            ? "Keep both voices audible in the room or use speakerphone."
            : "Scribe records your microphone and the selected application’s audio; other audio from that application may be included."}</p>
          <p>Encrypted audio uploads while you record. If you go offline, saved audio waits on this Mac.</p></details>` : ""}

          ${provider ? html`<div data-provider-review></div>`
            : html`<p class="fixed-status" role="status">${this.#snapshot.statusCode}</p>`}
        </main>
      </div>
    `;
  }

  #isDesktopCompact(): boolean {
    // Adapt content to the provider's chosen height; never resize their window.
    return window.innerHeight <= 420;
  }

  #meetingWindowRequired(): boolean {
    const desktop = this.#snapshot.desktop;
    return desktop?.audioMode === "meeting" && ["ready", "interrupted", "stopped"].includes(desktop.phase)
      && desktop.meetingWindows !== undefined && (!this.#selectedMeetingWindow() || this.#needsCallConfirmation());
  }

  #selectedMeetingWindow() {
    const catalog = this.#snapshot.desktop?.meetingWindows;
    return catalog?.state === "ready" ? catalog.windows.find(row => row.id === catalog.selectedId) : undefined;
  }

  #hasRecordedCall(): boolean {
    return this.#snapshot.recordedChunks > 0 || this.#snapshot.elapsedSeconds > 0
      || this.#snapshot.desktop !== undefined && this.#snapshot.desktop.coverage !== "not_started";
  }

  #needsCallConfirmation(): boolean {
    return ["capture_call_changed", "capture_call_selection_required"].includes(this.#snapshot.statusCode);
  }

  #renderMeetingWindowSelection(): TemplateResult {
    const desktop = this.#snapshot.desktop!, catalog = desktop.meetingWindows!, selected = this.#selectedMeetingWindow();
    const confirmed = this.#needsCallConfirmation() ? undefined : selected;
    const open = this.#meetingWindowPickerOpen || !selected;
    const disabled = this.#busy || this.#stopping || desktop.phase === "preparing";
    return html`<div class="meeting-window-selection">
      <div class="provider-call-summary" aria-live="polite"><div><strong>${confirmed ? "Call selected" : selected ? "Confirm your call" : "Choose your call"}</strong>
        <span data-testid="selected-meeting-window">${selected?.title ?? "Select the Zoom or Chrome window for this visit."}</span></div>
        ${selected ? html`<button class="provider-text-link" data-testid="change-meeting-window" ?disabled=${disabled}
          aria-expanded=${String(open)} aria-controls="recording-call-picker" @click=${this.#openMeetingWindowPicker}>Change</button>` : ""}</div>
      ${this.#meetingWindowRequired() ? html`<p class="meeting-window-required" role="status">
        Choose your call below to enable ${this.#snapshot.state === "paused" ? "Resume recording" : "Start recording"}. No audio is being recorded.</p>` : ""}
      <div class="provider-call-picker" id="recording-call-picker" ?hidden=${!open}>
        <label>Which call?<select data-testid="meeting-window" aria-describedby="meeting-window-help"
          ?disabled=${disabled} @change=${this.#changeMeetingWindow}>
          <option value="" ?selected=${!confirmed}>Choose the window for this visit</option>
          ${catalog.windows.map(row => html`<option value=${row.id} ?selected=${confirmed?.id === row.id}>${row.title}</option>`)}
        </select></label><div class="provider-call-picker-actions">
          <button class="provider-text-link" data-testid="refresh-meeting-windows" ?disabled=${disabled}
            @click=${this.#refreshMeetingWindows}>Refresh calls</button>
          ${confirmed ? html`<button class="provider-text-link" data-testid="close-meeting-window-picker" ?disabled=${disabled}
            @click=${this.#closeMeetingWindowPicker}>Done</button>` : ""}</div>
      </div><small id="meeting-window-help">${desktop.phase === "preparing" ? "Checking your calls… No recording has started."
        : catalog.state === "unavailable" ? "Calls could not be loaded. Check recording access, then refresh calls."
        : catalog.windows.length === 0 ? "Open your visit in Zoom or Chrome, then refresh calls."
        : "Records your microphone and all audio from this app. In Chrome, close other tabs playing sound."}</small>
    </div>`;
  }

  #isCancelledEmptyStart(): boolean {
    // A confirmed native pause plus an empty initial attempt is distinct from
    // pausing a visit. The retry uses the same retained recorder, not a new one.
    return this.#cancelledStart && this.#snapshot.state === "paused"
      && this.#snapshot.statusCode === "capture_paused" && this.#snapshot.recordedChunks === 0
      && this.#snapshot.queuedChunks === 0 && this.#snapshot.elapsedSeconds === 0
      && (this.#snapshot.native?.phase === "paused" || this.#snapshot.desktop?.phase === "ready"
        && this.#snapshot.desktop.coverage === "not_started");
  }

  #isExpiredEmptyStart(): boolean {
    // This status is issued only after confirmed physical stop with no capture
    // coverage/history. queuedChunks can include unused reserved slots, not audio.
    return this.#provider?.captureMode === "desktop_meeting" && this.#snapshot.state === "paused"
      && this.#snapshot.statusCode === "capture_setup_expired" && this.#snapshot.recordedChunks === 0
      && this.#snapshot.elapsedSeconds === 0 && this.#snapshot.desktop?.phase === "interrupted"
      && this.#snapshot.desktop.coverage === "not_started";
  }

  #uploadAfterStop(): boolean {
    // Native sealed means physical stop plus durable completion intent. Desktop
    // only enters this copy after its native stop and retained-flow transition.
    return this.#snapshot.native?.phase === "sealed" || this.#snapshot.desktop?.phase === "stopped"
      && (this.#snapshot.state === "uploading" || this.#snapshot.statusCode === "capture_upload_settling");
  }

  #renderProviderProgress(): TemplateResult {
    const desktopProvider = this.#provider?.captureMode === "desktop_meeting";
    const nativeProvider = this.#provider?.captureMode === "native_microphone";
    // While the iOS input meter owns live audio feedback, hide the generic status.
    const hideLiveStatus = nativeProvider && this.#snapshot.state === "recording" && !this.#stopping;
    const savedAudio = this.#snapshot.recordedChunks > 0 ? "Saved audio is retained." : "No saved audio has been confirmed.";
    const uploadProgress = this.#snapshot.native?.uploadProgress ?? this.#snapshot.uploadProgress;
    return html`<section class=${desktopProvider || nativeProvider ? "recording-progress" : "flow-card"} aria-label="Recording progress">
            <p role="status" ?hidden=${hideLiveStatus} class=${this.#snapshot.state === "recording" && !this.#stopping ? "recording-live" : ""}>${this.#snapshot.reconnecting ? "Reconnecting to your call… Speech during this gap is not recorded." : this.#stopping
              && this.#snapshot.native?.phase !== "sealing" && !this.#uploadAfterStop()
              ? this.#isStarting() ? "Cancelling start… Waiting for recording to stop." : "Stopping recording…"
              : !this.#snapshot.desktop && (this.#snapshot.statusCode === "capture_starting"
              || this.#busy && this.#snapshot.state === "ready") ? nativeProvider
                ? html`<strong>Starting microphone…</strong><span class="recording-state-detail">Recording is not confirmed yet.</span>`
                : "Starting microphone… Recording is not confirmed yet."
              : this.#snapshot.desktop?.phase === "preparing"
                ? html`<strong>Preparing your recording…</strong><span class="recording-state-detail">Recording has not started. Keep this screen open, or return to Your encounters to cancel.</span>`
              : this.#snapshot.desktop?.phase === "starting"
              ? this.#snapshot.statusCode === "capture_window_selection_pending"
                ? "Choose your meeting window. Recording has not started."
                : this.#snapshot.desktop.audioMode === "microphone"
                  ? "Starting microphone… Recording has not started yet." : "Starting microphone and application audio… Recording has not started yet."
              : this.#snapshot.desktop?.phase === "stopping" ? this.#snapshot.statusCode === "capture_stop_acknowledgement_pending"
                ? "Confirming recording stopped…" : "Stopping recording…"
              : this.#snapshot.desktop?.phase === "stop_unconfirmed" ? "Recording may still be active. Choose Retry finish recording to confirm it has stopped."
              : this.#snapshot.statusCode === "capture_stop_acknowledgement_pending"
                ? "Recording has stopped. Retry confirmation before uploading."
              : this.#snapshot.desktop?.phase === "permission_required" ? this.#snapshot.desktop.audioMode === "microphone"
                ? "Microphone access is needed. Choose Set up recording access. If access was denied, enable Scribe in macOS Settings, then retry."
                : "Microphone and application-audio access are needed. Choose Set up recording access. macOS may ask for microphone and screen-recording permission."
              : this.#snapshot.statusCode === "capture_stopping" ? "Stopping recording…"
              : this.#snapshot.statusCode === "capture_sealing" ? "Saving recording before upload…"
              : this.#snapshot.statusCode === "capture_call_changed" ? this.#hasRecordedCall()
                ? `Return to this visit’s original call, then ${this.#selectedMeetingWindow() ? "choose Change to select it" : "select it below"}. If it has ended, choose Finish visit. No audio is being recorded.`
                : `The call changed. Bring this visit’s call to the front, then ${this.#selectedMeetingWindow() ? "choose Change to select it again" : "select it below"}. No audio is being recorded.`
              : this.#snapshot.statusCode === "capture_call_selection_required" ? "Choose the call for this visit below, then try recording again. No audio is being recorded."
              : this.#snapshot.statusCode === "capture_call_unavailable" ? "Your calls could not be checked. Refresh calls below, then try recording again. No audio is being recorded."
              : this.#snapshot.statusCode === "capture_start_failed" ? this.#snapshot.desktop
                ? "Recording did not start. Check the selected audio source, then try again."
                : "Recording could not start. Check your microphone and connection, then retry Resume."
              : this.#canRetryMicrophoneSetup() ? "Microphone setup could not finish. Retry setup on this visit. Saved work is retained."
              : this.#snapshot.statusCode === "capture_preparation_failed" ? "Recording preparation could not finish. Reopen this encounter to retry. Saved work is retained."
              : this.#snapshot.statusCode === "capture_setup_expired" ? this.#isExpiredEmptyStart()
                ? html`<strong>Recording has not started</strong><span class="recording-state-detail">Start recording when you’re ready. Your visit is still here.</span>`
                : "Recording setup expired. Confirm recording status before continuing."
              : this.#snapshot.statusCode === "capture_recovery_pending" ? "Recording is stopped. Saving is not confirmed. Choose Retry saving."
              : this.#snapshot.statusCode === "capture_start_unconfirmed" ? "Recording start could not be confirmed. Stop confirmation is required before recording can resume."
              : this.#snapshot.statusCode === "capture_storage_low" ? desktopProvider && this.#snapshot.state === "ready" && this.#snapshot.recordedChunks === 0
                ? "Not enough space on this Mac to record safely. Recording has not started. Free up space, then choose Start recording to check again."
                : `Not enough device storage to continue recording. ${savedAudio} Free up space, then retry recording, or finish recording.`
              : this.#snapshot.statusCode === "capture_storage_unavailable" ? desktopProvider && this.#snapshot.state === "ready" && this.#snapshot.recordedChunks === 0
                ? "Scribe could not check space on this Mac. Recording has not started. Choose Start recording to check again."
                : `Device storage could not be checked. ${savedAudio} Retry before continuing to record.`
              : this.#snapshot.statusCode === "capture_tail_not_saved" ? "Recording has stopped, but the last part could not be saved. Earlier saved audio is retained. Keep this visit and contact support before continuing or uploading."
              : this.#snapshot.statusCode === "capture_interrupted" ? `Recording was interrupted. ${savedAudio} Speech during the gap was not recorded, and the last part may be missing. Resume recording and repeat the last part when ready.`
              : this.#snapshot.statusCode === "capture_paused" ? this.#isDesktopCompact() || nativeProvider
                ? html`<strong>${this.#isCancelledEmptyStart() ? "Start canceled" : "Paused"}</strong><span class="recording-state-detail">${this.#isCancelledEmptyStart()
                  ? "Recording has not started. Start when ready." : "No audio is being recorded."}</span>`
                : "Recording is paused. Resume when ready, or finish recording. Missing speech during the pause cannot be recovered."
              : this.#snapshot.statusCode === "capture_no_saved_audio" ? "No audio was saved from this recording. Resume recording when ready."
              : this.#snapshot.statusCode === "capture_reopen_required" ? "Recording is stopped. Return to Your encounters and reopen this visit to recover saved work."
              : this.#snapshot.statusCode === "capture_resume_pending" ? `Recording has not resumed. Check your connection, then choose Resume recording. ${savedAudio}`
              : this.#snapshot.statusCode === "capture_upload_pending" ? "Recording has stopped. Your saved recording is waiting for upload confirmation. Check your connection and retry."
              : this.#snapshot.statusCode === "capture_upload_settling" ? "Recording stopped. Finishing the current upload…"
              : this.#snapshot.statusCode === "capture_upload_confirming" ? "Audio uploaded. Confirming receipt before transcription…"
              : this.#snapshot.state === "uploading" ? "Recording stopped. Uploading your saved audio…"
              : this.#snapshot.state === "error" ? "Recording needs recovery in your workspace"
              : this.#snapshot.desktop?.phase === "stopped" ? "Recording stopped"
              : this.#snapshot.desktop?.phase === "interrupted" ? "Recording interrupted. Confirm stop before uploading."
              : this.#snapshot.state === "recording" ? "Recording"
              : this.#snapshot.statusCode === "audio_capture_native_stop_failed"
                ? "Recording may still be active. Choose Retry finish recording to confirm it has stopped."
              : this.#snapshot.state === "paused" ? "Recording interrupted. Confirm stop before uploading."
              : this.#meetingWindowRequired() ? "Choose your call"
              : "Ready to record"}</p>
            ${this.#isStarting() && !this.#stopping ? html`<p data-testid="startup-progress" aria-live="off">
              ${this.#snapshot.statusCode === "capture_window_selection_pending" ? "Waiting for window selection" : "Connecting"}
              · ${this.#startupSeconds}s. ${nativeProvider ? "Check the microphone feedback before continuing the visit."
                : "Wait for Recording and an advancing timer before speaking."}
              ${this.#startupSeconds >= 4 && this.#canStop() ? "Taking longer than expected. Choose Cancel start to stop waiting safely." : ""}
            </p>` : ""}
            ${uploadProgress && (this.#snapshot.state === "uploading" || this.#snapshot.statusCode === "capture_upload_settling") ? html`<label>
              Audio uploaded ${Math.floor(uploadProgress.registered * 100 / Math.max(1, uploadProgress.total))}%
              <progress aria-label="Audio upload" max=${uploadProgress.total || 1}
                value=${uploadProgress.registered}></progress>
            </label>` : ""}
            <p class="recording-duration"><span>${nativeProvider ? "Elapsed" : "Recorded"}</span> <strong>${formatDuration(this.#snapshot.elapsedSeconds)}</strong></p>
            ${desktopProvider && this.#snapshot.desktop?.phase === "recording" && !this.#stopping
              ? html`<p class="recording-control-hint">Use Pause for a break. Finish recording when the visit is finished.</p>` : ""}
            ${this.#snapshot.remainingAuthoritySeconds === null || this.#isExpiredEmptyStart() ? "" : desktopProvider
              ? ""
              : html`<p ?hidden=${nativeProvider && this.#snapshot.remainingAuthoritySeconds > 300}>Recording window remaining: ${formatDuration(this.#snapshot.remainingAuthoritySeconds)}</p>`}
          </section>`;
  }

  #renderTranscript(): TemplateResult | string {
    const transcript = this.#snapshot.transcript;
    if (transcript === null) return "";
    return html`
      <div class="transcript" aria-label="Read-only synthetic transcript">
        <h3>Read-only transcript</h3>
        ${transcript.segments.map((segment) => html`
          <p><strong>${segment.speaker_role}</strong> ${segment.content}</p>
        `)}
      </div>
    `;
  }

  readonly #onConsentChange = (event: Event): void => {
    this.#consented = (event.currentTarget as HTMLInputElement).checked;
    this.requestUpdate();
  };

  readonly #prepare = (): void => {
    void this.#run(async () => {
      const controller = await this.#getController();
      await controller.prepare(SYNTHETIC_ENCOUNTER);
    });
  };

  readonly #record = (): Promise<void> => this.#recordWithGuard(undefined,
    beginRecordReadyTiming(this.#provider?.recordReadyDiagnostic));

  #recordWithGuard(current?: () => boolean, readyTiming?: RecordReadyTiming, actionSignal?: AbortSignal): Promise<void> {
    const binding = this.#provider;
    this.#cancelledStart = false; this.#chooserUnavailable = false;
    return this.#run(async () => {
      await this.#selectMicrophone();
      if (this.#providerClosed || current && !current()) return;
      await startWithRecordReadyTiming(this.#requireController(), readyTiming, () => !!binding
        && this.isConnected && this.#provider === binding && !this.#providerClosed
        && !binding.signal.aborted && !actionSignal?.aborted);
    }, "record").finally(() => readyTiming?.cancel());
  }

  readonly #stop = (): void => {
    if (this.#snapshot.desktop || this.#snapshot.native) {
      if (this.#stopping) return;
      this.#cancelledStart = this.#isStarting() && this.#snapshot.recordedChunks === 0;
      this.#continueAfterFinish = !this.#cancelledStart;
      if (this.#continueAfterFinish) void this.#provider?.onFinishVisit?.().catch(() => { /* Stop proceeds; recovery stays explicit if intent could not persist. */ });
      this.#stopping = true; this.requestUpdate();
      const finishTiming = beginWorkflowTiming("stop-upload");
      let outcome: WorkflowTimingOutcome = "resolved";
      // Startup can be cancelled even while its Start promise is pending.
      void this.#requireController().stopRecording().catch(() => { outcome = "threw"; }).finally(() => {
        this.#stopping = false; this.requestUpdate();
        finishTiming(this.#providerClosed ? "cancelled" : outcome);
      });
      return;
    }
    void this.#run(async () => this.#requireController().stopRecording(), "stop-upload");
  };

  readonly #showWindowChooser = (): void => {
    if (this.#showingChooser || this.#stopping || this.#snapshot.statusCode !== "capture_window_selection_pending") return;
    const controller = this.#provider?.controller;
    if (!controller?.showWindowChooser) return;
    this.#showingChooser = true; this.#chooserUnavailable = false; this.requestUpdate();
    // This must remain independent of the pending Start operation's busy guard.
    void controller.showWindowChooser().catch(() => { this.#chooserUnavailable = true; }).finally(() => {
      this.#showingChooser = false; this.requestUpdate();
    });
  };

  readonly #changeDesktopAudio = (event: Event): void => {
    const mode = (event.target as HTMLSelectElement).value;
    if (mode !== "microphone" && mode !== "meeting") return;
    void this.#run(async () => { await this.#requireController().selectDesktopAudio?.(mode); this.#meetingWindowPickerOpen = false; });
  };

  readonly #openMeetingWindowPicker = (): void => {
    if (this.#busy || this.#stopping) return;
    this.#meetingWindowPickerOpen = true; this.requestUpdate();
    void this.updateComplete.then(() => { if (!this.#providerClosed) this.querySelector<HTMLSelectElement>('[data-testid="meeting-window"]')?.focus(); });
  };
  readonly #closeMeetingWindowPicker = (): void => {
    if (this.#busy || this.#stopping || !this.#selectedMeetingWindow() || this.#needsCallConfirmation()) return;
    this.#meetingWindowPickerOpen = false; this.requestUpdate();
    void this.updateComplete.then(() => { if (!this.#providerClosed) this.querySelector<HTMLButtonElement>('[data-testid="change-meeting-window"]')?.focus(); });
  };

  readonly #changeMeetingWindow = (event: Event): void => {
    const id = (event.target as HTMLSelectElement).value;
    if (!isUuid(id)) return;
    void this.#run(async () => {
      const controller = this.#requireController();
      await controller.selectMeetingWindow?.(id);
      if (!this.#providerClosed && this.#provider?.controller === controller && this.#selectedMeetingWindow()?.id === id) this.#meetingWindowPickerOpen = false;
    }).then(() => { if (!this.#providerClosed && !this.#meetingWindowPickerOpen) this.querySelector<HTMLButtonElement>('[data-testid="change-meeting-window"]')?.focus(); });
  };
  readonly #refreshMeetingWindows = (): void => {
    void this.#run(async () => this.#requireController().refreshMeetingWindows?.());
  };

  readonly #refreshPermissions = (): void => {
    void this.#run(async () => this.#requireController().refreshPermissions?.());
  };

  readonly #pause = (): void => { this.#cancelledStart = false; void this.#run(async () => this.#requireController().pauseRecording?.(), "pause"); };
  readonly #resume = (): void => { void this.#run(async () => {
    this.#cancelledStart = false;
    await this.#selectMicrophone();
    if (this.#providerClosed) return;
    await this.#requireController().resumeRecording?.();
  }, "resume"); };

  #renderRecordingActions(): TemplateResult {
    const provider = this.#provider;
    const nativeProvider = provider?.captureMode === "native_microphone";
    const desktopProvider = provider?.captureMode === "desktop_meeting";
    return html`<div class="record-actions">
              ${desktopProvider && this.#snapshot.desktop?.phase === "preparing" && this.#pendingProviderActionSignal
                && !this.#pendingProviderActionSignal.aborted ? html`<button class="secondary"
                  data-workspace-action="cancel-recording-action">Cancel recording start</button>` : ""}
              ${desktopProvider && this.#snapshot.statusCode === "capture_window_selection_pending"
                && provider.controller.showWindowChooser ? html`<button class="primary" data-testid="show-window-chooser"
                ?disabled=${this.#showingChooser || this.#stopping} @click=${this.#showWindowChooser}>${this.#showingChooser
                  ? "Showing chooser…" : "Show window chooser"}</button>` : ""}
              <button
                data-testid="record-button"
                class="record-button"
                ?hidden=${(nativeProvider || desktopProvider) && (this.#snapshot.state !== "ready" && this.#snapshot.desktop?.phase !== "preparing" || this.#isStarting())}
                aria-label=${provider ? "Start recording" : this.#sourceKind === "microphone"
                  ? "Start foreground microphone test recording"
                  : "Start silent synthetic recording"}
                ?disabled=${this.#snapshot.state !== "ready" || this.#busy || this.#stopping
                  || this.#meetingWindowPickerOpen
                  || this.#needsCallConfirmation()
                  || this.#snapshot.desktop !== undefined && this.#snapshot.desktop.phase !== "ready"
                  || this.#meetingWindowRequired()}
                @click=${this.#record}
              >
                <span aria-hidden="true"></span>
                ${this.#busy && this.#snapshot.state === "ready" || this.#snapshot.statusCode === "capture_starting" ? "Starting…" : desktopProvider ? "Start recording" : "Record"}
              </button>
              ${provider?.controller.pauseRecording && this.#snapshot.state === "recording"
                && (!this.#snapshot.desktop || this.#snapshot.desktop.phase === "recording") ? html`<button
                class="secondary" data-testid="pause-recording" ?disabled=${this.#busy || this.#stopping}
                @click=${this.#pause}>Pause</button>` : ""}
              ${provider?.controller.resumeRecording && this.#snapshot.state === "paused"
                && this.#snapshot.statusCode !== "capture_stop_acknowledgement_pending"
                && (!this.#snapshot.desktop || ["ready", "interrupted", "stopped"].includes(this.#snapshot.desktop.phase))
                && (!this.#snapshot.native || this.#snapshot.native.phase === "paused") ? html`<button
                class=${this.#snapshot.statusCode === "capture_recovery_pending" ? "secondary" : "primary"} data-testid="resume-recording" ?disabled=${this.#busy || this.#stopping
                  || this.#meetingWindowPickerOpen
                  || this.#needsCallConfirmation()
                  || this.#meetingWindowRequired()}
                @click=${this.#resume}>${this.#isCancelledEmptyStart() || this.#isExpiredEmptyStart()
                    ? "Start recording" : "Resume recording"}</button>` : ""}
              ${this.#canRetryMicrophoneSetup() ? html`<button class="primary" data-workspace-action="refresh-visit"
                ?disabled=${this.#busy || this.#stopping || this.#snapshot.native?.busy}>Retry microphone setup</button>` : ""}
              ${this.#isExpiredEmptyStart() ? html`<button class="secondary" data-testid="empty-setup-encounters"
                data-workspace-action="encounters" ?disabled=${this.#busy || this.#stopping}>Your encounters</button>` : ""}
              <button
                data-testid="stop-button"
                class=${provider && ["capture_recovery_pending", "capture_stop_acknowledgement_pending"].includes(this.#snapshot.statusCode) ? "primary" : "secondary"}
                ?hidden=${(desktopProvider || nativeProvider) && (!this.#canStop() || this.#isCancelledEmptyStart()
                  || this.#isExpiredEmptyStart()) && !this.#stopping}
                ?disabled=${!this.#canStop() || this.#stopping || !this.#snapshot.desktop && !this.#snapshot.native && this.#busy}
                @click=${this.#stop}
              >
                ${this.#stopping ? this.#snapshot.native?.phase === "sealing" ? "Saving…"
                  : this.#uploadAfterStop() ? this.#snapshot.statusCode === "capture_upload_confirming" ? "Confirming upload…" : "Uploading…"
                  : this.#isStarting() ? "Cancelling start…" : "Stopping…"
                  : this.#isStarting() && this.#snapshot.recordedChunks === 0 ? "Cancel start"
                  : this.#snapshot.statusCode === "capture_stop_acknowledgement_pending" ? "Retry confirmation and upload"
                  : this.#snapshot.statusCode === "capture_recovery_pending" ? "Retry saving"
                  : this.#snapshot.desktop?.phase === "stop_unconfirmed" || this.#snapshot.statusCode === "audio_capture_native_stop_failed"
                  ? "Retry finish recording" : provider ? "Finish visit" : "Stop and upload"}
              </button>
              ${this.#snapshot.desktop?.phase === "permission_required" ? html`<button class="secondary"
                data-testid="refresh-permissions" ?disabled=${this.#busy} @click=${this.#refreshPermissions}>Set up recording access</button>` : ""}
              ${this.#canRetryUpload() ? html`<button class="primary" data-testid="retry-upload"
                ?disabled=${this.#busy || this.#stopping} @click=${this.#retryUpload}>Retry upload</button>` : ""}
            </div>`;
  }

  #isNativeIPhone(): boolean {
    return !this.#snapshot.desktop && this.#sourceKind === "microphone"
      && Capacitor.isNativePlatform() && Capacitor.getPlatform() === "ios";
  }

  readonly #changeMicrophone = (event: Event): void => {
    if (this.#busy || this.#stopping || !["ready", "paused"].includes(this.#snapshot.state)) return;
    const value = (event.currentTarget as HTMLSelectElement).value;
    if (value !== "built_in" && value !== "bluetooth" && value !== "external") return;
    this.#microphoneInput = value; this.#microphoneError = false; this.requestUpdate();
  };

  readonly #changeAudioInput = (event: Event): void => {
    const id = (event.currentTarget as HTMLSelectElement).value;
    if (this.#busy || this.#stopping || !this.#snapshot.inputDevices?.some(row => row.id === id)) return;
    void this.#run(async () => { await this.#provider?.controller.selectAudioInput?.(id); }, "change-audio");
  };

  async #selectMicrophone(): Promise<void> {
    if (!this.#isNativeIPhone()) return;
    if (this.#provider?.controller.selectAudioInput && this.#snapshot.selectedInputId) return;
    this.#microphoneError = false;
    try {
      if (this.#provider?.controller.selectMicrophoneInput) {
        await this.#provider.controller.selectMicrophoneInput(this.#microphoneInput); return;
      }
      const result = await IOSPCM.selectMicrophoneInput?.({ input: this.#microphoneInput });
      if (!result || typeof result !== "object" || !("version" in result) || result.version !== 1
        || !("input" in result) || result.input !== this.#microphoneInput) throw new Error("Microphone unavailable");
    } catch {
      this.#microphoneError = true;
      throw new Error("Microphone unavailable");
    }
  }

  readonly #refreshStatus = (): void => {
    void this.#run(async () => this.#requireController().refreshTranscriptionStatus(), "transcript-refresh");
  };

  readonly #retryUpload = (): void => {
    if (!this.#canRetryUpload() || this.#stopping) return;
    void this.#run(async () => this.#provider!.resumePendingUpload!(), "upload-retry");
  };

  async #getController(): Promise<CaptureFlowController> {
    if (this.#controller !== undefined) return this.#controller;
    const bff = new HttpCaptureBff();
    this.#queueStorage = await EncryptedIndexedDbQueueStorage.open();
    this.#flowStore = await EncryptedIndexedDbFlowStore.open();
    const queue = new CaptureQueue(this.#queueStorage);
    const source = await createCaptureSource();
    this.#sourceKind = source.kind;
    this.#controller = new CaptureFlowController({
      bff,
      flowStore: this.#flowStore,
      queue,
      queueTransport: new BffCaptureQueueTransport(
        bff,
        new HttpCiphertextUploadTarget([globalThis.location.origin]),
      ),
      source,
    });
    this.#unsubscribe = this.#controller.subscribe((snapshot) => {
      this.#snapshot = snapshot;
      this.requestUpdate();
    });
    return this.#controller;
  }

  #requireController(): ProviderRecorderController {
    if (this.#provider) return this.#provider.controller;
    if (this.#controller === undefined) throw new Error("capture flow is not prepared");
    return this.#controller;
  }

  async #run(operation: () => Promise<void>, timingAction?: string): Promise<void> {
    if (this.#busy) return;
    this.#busy = true;
    this.requestUpdate();
    const finishTiming = beginWorkflowTiming(timingAction);
    let outcome: WorkflowTimingOutcome = "resolved";
    try {
      await operation();
    } catch {
      outcome = "threw";
      // The controller exposes fixed metadata-only status codes. Raw failures stay suppressed.
      if (this.#snapshot.state === "idle") {
        this.#snapshot = {
          ...this.#snapshot,
          state: "error",
          statusCode: "synthetic_preview_failed",
        };
      }
    } finally {
      this.#busy = false;
      this.requestUpdate();
      finishTiming(this.#providerClosed ? "cancelled" : outcome);
    }
  }

  #canRetryMicrophoneSetup(): boolean {
    return this.#provider?.captureMode === "native_microphone" && this.#snapshot.native?.phase === "failed"
      && this.#snapshot.statusCode === "capture_preparation_failed";
  }

  #canStop(): boolean {
    if (this.#snapshot.native) return ["starting", "recording", "paused", "stopPending"].includes(this.#snapshot.native.phase);
    if (this.#snapshot.desktop) return ["starting", "recording", "interrupted", "stop_unconfirmed"].includes(this.#snapshot.desktop.phase);
    return this.#snapshot.state === "recording" || this.#snapshot.state === "paused";
  }

  #canRetryUpload(): boolean {
    return !!this.#provider?.resumePendingUpload && !this.#providerClosed && !this.#provider.signal.aborted
      && this.#snapshot.state === "uploading" && this.#snapshot.statusCode === "capture_upload_pending"
      && (!this.#snapshot.desktop || this.#snapshot.desktop.phase === "stopped");
  }
}

customElements.define("cosmaneura-capture", CaptureApp);

function formatDuration(totalSeconds: number): string {
  const safeSeconds = Math.max(0, Math.floor(totalSeconds));
  const minutes = Math.floor(safeSeconds / 60);
  const seconds = safeSeconds % 60;
  if (minutes >= 60) {
    return `${String(Math.floor(minutes / 60))}:${String(minutes % 60).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  }
  return `${String(minutes)}:${String(seconds).padStart(2, "0")}`;
}

function queueStatus(snapshot: CaptureFlowSnapshot): string {
  if (snapshot.state === "uploading") return `${String(snapshot.recordedChunks)} uploading`;
  if (snapshot.state === "processing" || snapshot.state === "complete") return "0 pending";
  return `${String(snapshot.recordedChunks)} encrypted · ${String(snapshot.queuedChunks)} reserved`;
}

function displayFlowState(state: CaptureFlowSnapshot["state"]): string {
  return state === "complete" ? "ready" : state;
}

function displayTranscriptionStatus(snapshot: CaptureFlowSnapshot): string {
  const status = snapshot.transcriptionStatus?.status;
  if (status === undefined) return "not requested";
  return status === "completed" ? "ready" : status;
}
