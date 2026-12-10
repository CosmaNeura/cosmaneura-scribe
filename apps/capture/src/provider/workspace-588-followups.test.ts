import { afterEach, describe, expect, it, vi } from "vitest";
import { Surface } from "./test-workspace-surface";
import { mountProviderWorkspace, type ProviderWorkspaceHost } from "./workspace";
import type { EncounterDraft, EncounterSetupState, ProviderEncounterSetup } from "./encounter-setup";
import { parseCreatorReview } from "../../../review-ui/src/creator-review-api";
import type { JournalSnapshot } from "./workspace-journal";

vi.mock("../capture-app", () => ({}));
vi.mock("./workspace.css", () => ({}));
vi.mock("./signin-preparation", () => ({
  setupSignInPreparation: () => ({
    ready: () => undefined, invalidate: () => undefined, handoff: () => undefined, close: () => undefined,
  }),
}));
vi.mock("./workflow-timing", () => ({ beginWorkflowTiming: () => () => undefined }));
vi.mock("./record-ready-timing", () => ({ beginRecordReadyTiming: () => undefined }));
vi.mock("./provider-preferences", () => ({ providerPreferences: async () => ({ value: null, remember: async () => undefined }) }));
vi.mock("../../../review-ui/src/creator-review-panel", () => ({ mountCreatorReview: vi.fn(() => vi.fn()) }));
vi.mock("./preparation-controls", () => ({ bindPreparationControls: () => ({
  ready: () => false, snapshot: () => null, close: async () => undefined,
}) }));

const disposers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const dispose of disposers.splice(0)) await dispose();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const id = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const suffix = "01j" + "0".repeat(23);
const appointmentRef = "appointment_" + suffix;
const sessionId = id(2);
const account = { email: "synthetic@example.test", environment: "Staging" };
const click = (root: Surface, action: string, appointment = appointmentRef): void => {
  const button = new Surface();
  button.dataset.workspaceAction = action;
  if (action === "open" || action === "hide-visit") button.dataset.appointment = appointment;
  if (action === "select-patient") button.dataset.patient = "patient_" + suffix;
  const event = new Event("click");
  Object.defineProperty(event, "target", { value: button });
  root.dispatchEvent(event);
};

describe("CTO-52c #588 follow-ups workspace", () => {
  it("does not open busyEscape during a recording step after 20s", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("Element", Surface);
    vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible" }));
    vi.stubGlobal("ResizeObserver", class { observe(): void {} disconnect(): void {} });
    const root = new Surface();
    const scope = { appointmentRef, bindingRef: "scribe_capture_binding_" + suffix, workspaceId: id(1) };
    const view = parseCreatorReview({
      schema_version: "1.0", session_id: sessionId, status: "created",
      source: null, working: null, review_queue: null,
    }, sessionId);
    const journal: JournalSnapshot = {
      revision: "1",
      progress: {
        admission: {
          key: id(3),
          languageMode: "en-US",
          attestation: {
            modality: "in_person",
            participant_regions: [],
            method: "verbal_attestation",
            all_parties_consented: true,
            granted_at: new Date().toISOString(),
          },
        },
        sessionId, uploaded: false, pendingSave: null,
      },
    };
    let releaseAcquisition!: () => void;
    const host: ProviderWorkspaceHost = {
      signal: new AbortController().signal,
      listEncounters: vi.fn(async () => [{ appointmentRef, title: "Invented visit", detail: "Synthetic" }]),
      createEncounter: vi.fn(),
      openEncounter: vi.fn(async () => ({
        encounter: { appointmentRef, title: "Invented visit", detail: "Synthetic" },
        scope,
        request: vi.fn(async () => Response.json({
          contract_version: "1", checked_at: new Date().toISOString(), operation: "creator_review",
          receipt: view,
        })),
        signal: new AbortController().signal,
        journal: { load: async () => journal, save: vi.fn() },
        openingReview: { scope, receivedAt: Date.now(), view },
        reviewJournal: () => ({ load: async () => null, save: vi.fn(), clear: vi.fn() }),
        recorder: vi.fn(async () => {
          await new Promise<void>(resolve => { releaseAcquisition = resolve; });
          throw new Error("synthetic_recorder_hang_released");
        }),
        openInCore: vi.fn(),
      })),
    };
    disposers.push(mountProviderWorkspace(root as unknown as HTMLElement, host));
    await vi.waitFor(() => expect(root.attributes.has("aria-busy")).toBe(false));
    click(root, "open");
    await vi.waitFor(() => expect(host.openEncounter).toHaveBeenCalled());
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(20_000);
    const progress = root.querySelector("[data-workspace-progress]")!;
    expect(progress.innerHTML).not.toContain("cancel-busy");
    expect(progress.innerHTML).not.toContain(">Cancel<");
    expect(progress.textContent).toContain("recording is not interrupted");
    const opens = vi.mocked(host.openEncounter).mock.calls.length;
    click(root, "open");
    await Promise.resolve();
    expect(vi.mocked(host.openEncounter).mock.calls.length).toBe(opens);
    releaseAcquisition();
    await Promise.resolve();
    await Promise.resolve();
  });

  it("cancel then retry create-visit completes exactly one visit", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("Element", Surface);
    vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible" }));
    vi.stubGlobal("ResizeObserver", class { observe(): void {} disconnect(): void {} });
    const root = new Surface();
    const created = {
      appointmentRef, title: "Visit", detail: "Synthetic", patientName: "Synthetic Patient",
      patientRef: "patient_" + suffix,
    };
    const pending: EncounterDraft = {
      creationKey: id(9),
      patient: { kind: "existing", patientRef: "patient_" + suffix },
      appointmentAt: "2026-10-27T12:00:00Z",
      title: "Visit",
    };
    let submits = 0;
    let completed = 0;
    let stateReads = 0;
    let firstSubmitAborted: boolean | undefined;
    const setup: ProviderEncounterSetup = {
      state: async (): Promise<EncounterSetupState> => {
        stateReads += 1;
        return { account: account.email, patients: [], moreResults: false, pending };
      },
      search: vi.fn(),
      submit: async (_draft: EncounterDraft | null, signal: AbortSignal) => {
        submits += 1;
        if (submits === 1) {
          await new Promise<never>((_resolve, reject) => {
            const fail = () => {
              firstSubmitAborted = signal.aborted;
              reject(new DOMException("The operation was aborted.", "AbortError"));
            };
            if (signal.aborted) fail();
            else signal.addEventListener("abort", fail, { once: true });
          });
        }
        completed += 1;
        return created;
      },
    };
    const host: ProviderWorkspaceHost = {
      signal: new AbortController().signal,
      account,
      encounterSetup: setup,
      listEncounters: vi.fn(async () => []),
      createEncounter: vi.fn(),
      openEncounter: vi.fn(async () => ({
        encounter: created,
        scope: { appointmentRef, bindingRef: "scribe_capture_binding_" + suffix, workspaceId: id(1) },
        request: vi.fn(async () => Response.json({
          contract_version: "1", checked_at: new Date().toISOString(), operation: "creator_review",
          receipt: parseCreatorReview({
            schema_version: "1.0", session_id: sessionId, status: "created",
            source: null, working: null, review_queue: null,
          }, sessionId),
        })),
        signal: new AbortController().signal,
        journal: { load: async () => ({ revision: null, progress: null }), save: vi.fn() },
        openingReview: {
          scope: { appointmentRef, bindingRef: "scribe_capture_binding_" + suffix, workspaceId: id(1) },
          receivedAt: Date.now(),
          view: null,
        },
        reviewJournal: () => ({ load: async () => null, save: vi.fn(), clear: vi.fn() }),
        recorder: vi.fn(async () => { throw new Error("No recorder"); }),
        openInCore: vi.fn(),
      })),
    };
    disposers.push(mountProviderWorkspace(root as unknown as HTMLElement, host));
    await vi.waitFor(() => expect(root.attributes.has("aria-busy")).toBe(false));
    click(root, "new-encounter");
    await vi.waitFor(() => expect(stateReads).toBeGreaterThan(0));
    await vi.waitFor(() => expect(root.attributes.has("aria-busy")).toBe(false));
    expect(root.querySelector("[data-workspace-content]")!.innerHTML).toContain("retry-creation");
    click(root, "retry-creation");
    await Promise.resolve();
    await Promise.resolve();
    expect(submits).toBe(1);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(root.querySelector("[data-workspace-progress]")!.innerHTML).toContain("Cancel");
    click(root, "cancel-busy");
    await Promise.resolve();
    await Promise.resolve();
    expect(firstSubmitAborted).toBe(true);
    expect(completed).toBe(0);
    await vi.waitFor(() => expect(root.attributes.has("aria-busy")).toBe(false));
    click(root, "new-encounter");
    await vi.waitFor(() => expect(root.attributes.has("aria-busy")).toBe(false));
    click(root, "retry-creation");
    await vi.waitFor(() => expect(completed).toBe(1));
    expect(completed).toBe(1);
    expect(submits).toBe(2);
  });

  it("escape opened during a slow non-recording step does not admit a second action once recording starts", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("Element", Surface);
    vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible" }));
    vi.stubGlobal("ResizeObserver", class { observe(): void {} disconnect(): void {} });
    const root = new Surface();
    const scope = { appointmentRef, bindingRef: "scribe_capture_binding_" + suffix, workspaceId: id(1) };
    const view = parseCreatorReview({
      schema_version: "1.0", session_id: sessionId, status: "created",
      source: null, working: null, review_queue: null,
    }, sessionId);
    const journal: JournalSnapshot = {
      revision: "1",
      progress: {
        admission: {
          key: id(3),
          languageMode: "en-US",
          attestation: {
            modality: "in_person",
            participant_regions: [],
            method: "verbal_attestation",
            all_parties_consented: true,
            granted_at: new Date().toISOString(),
          },
        },
        sessionId, uploaded: false, pendingSave: null,
      },
    };
    let releaseOpen!: () => void;
    let releaseAcquisition!: () => void;
    let acquisitionStarted = false;
    const host: ProviderWorkspaceHost = {
      signal: new AbortController().signal,
      listEncounters: vi.fn(async () => [{ appointmentRef, title: "Invented visit", detail: "Synthetic" }]),
      createEncounter: vi.fn(),
      openEncounter: vi.fn(async () => {
        await new Promise<void>(resolve => { releaseOpen = resolve; });
        return {
          encounter: { appointmentRef, title: "Invented visit", detail: "Synthetic" },
          scope,
          request: vi.fn(async () => Response.json({
            contract_version: "1", checked_at: new Date().toISOString(), operation: "creator_review",
            receipt: view,
          })),
          signal: new AbortController().signal,
          journal: { load: async () => journal, save: vi.fn() },
          openingReview: { scope, receivedAt: Date.now(), view },
          reviewJournal: () => ({ load: async () => null, save: vi.fn(), clear: vi.fn() }),
          recorder: vi.fn(async () => {
            acquisitionStarted = true;
            await new Promise<void>(resolve => { releaseAcquisition = resolve; });
            throw new Error("synthetic_recorder_hang_released");
          }),
          openInCore: vi.fn(),
        };
      }),
    };
    disposers.push(mountProviderWorkspace(root as unknown as HTMLElement, host));
    await vi.waitFor(() => expect(root.attributes.has("aria-busy")).toBe(false));
    click(root, "open");
    await vi.waitFor(() => expect(host.openEncounter).toHaveBeenCalledTimes(1));
    // Slow non-recording open: escape opens Cancel.
    await vi.advanceTimersByTimeAsync(20_000);
    expect(root.querySelector("[data-workspace-progress]")!.innerHTML).toContain("Cancel");
    // Continue into a recording step with escape still armed from the open hang.
    releaseOpen();
    await vi.waitFor(() => expect(acquisitionStarted).toBe(true));
    const opens = vi.mocked(host.openEncounter).mock.calls.length;
    click(root, "open");
    await Promise.resolve();
    expect(vi.mocked(host.openEncounter).mock.calls.length).toBe(opens);
    releaseAcquisition();
    await Promise.resolve();
    await Promise.resolve();
  });
});
