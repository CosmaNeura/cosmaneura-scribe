import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { chmodSync, realpathSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HttpCaptureBff } from "../../capture/src/bff/http-client";
import { HttpCiphertextUploadTarget } from "../../capture/src/bff/upload-target";
import { createMockBffServer } from "../../capture/src/mock-bff/server";
import { CaptureApp } from "../../capture/src/capture-app";
import type { ProviderCaptureBinding } from "../../capture/src/provider-binding";
import { connectDesktopRecorderView } from "../../capture/src/provider/desktop-recorder-view";
import { DesktopAudioPreflight } from "./desktop-audio-preflight.js";
import { DurableDesktopCoverage } from "./durable-provider-records.js";
import { DurableDesktopFlowStore } from "./durable-flow-store.js";
import { DurableDesktopQueueStorage } from "./durable-queue-store.js";
import { DurableDesktopRecordStore } from "./durable-record-store.js";
import { InMemoryRecordingIndicator } from "./recording-indicator.js";
import type { NativeMicrophoneInputService } from "./native-microphone-inputs.js";
import type { NativeMeetingWindow } from "./native-provider-presentation.js";
import { NativeProcessPCMDriver } from "./native-process-driver.js";
import { DesktopProviderRecorder, type DesktopProviderRecorderOptions } from "./provider-recorder.js";
import { DesktopProviderRecorderIpc } from "./provider-recorder-ipc.js";

/**
 * The catalogue title is the string providerMeetingWindows builds from the
 * window-server title. MacProviderPresentation.swift:41-42 prefixes "Chrome — "
 * and keeps the first 128 printable scalars. It does not read a URL.
 * Chrome 142 on Mac uses that window title as the active page title
 * (chrome/browser/ui/browser.cc GetWindowTitleFromWebContents, IS_MAC branch).
 */
function chromeCatalogueTitle(windowTitle: string): string {
  const visible = [...windowTitle].filter(character => {
    const code = character.codePointAt(0)!;
    return code >= 32 && code !== 127;
  }).slice(0, 128).join("");
  return `Chrome — ${visible}`;
}

const forgedProcessID = 4242;
const forgedWindowID = 9001;

function forgedChromeWindows(pageTitle: string): NativeMeetingWindow[] {
  const forged: NativeMeetingWindow = {
    application: "com.google.Chrome", processID: forgedProcessID, windowID: forgedWindowID,
    title: chromeCatalogueTitle(pageTitle),
  };
  return [
    { ...forged, windowID: 9002, title: chromeCatalogueTitle("Visit notes") },
    forged,
    { ...forged, windowID: 9003, title: chromeCatalogueTitle("Inbox") },
  ];
}

/** MacMeetingAudio.swift:96-98 accepts the window id, owning pid, and bundle. The title is not an input. */
function nativeIdentityWouldCapture(command: { application?: unknown; processID?: unknown; windowID?: unknown },
  windows: readonly NativeMeetingWindow[]): boolean {
  const candidate = windows.find(row => row.windowID === command.windowID);
  return candidate !== undefined && candidate.processID === command.processID && candidate.application === command.application;
}

interface CaptureCommand {
  readonly type: string;
  readonly application: string;
  readonly processID: number;
  readonly windowID: number;
  readonly hasTitle: boolean;
}

async function captureHelper(): Promise<{ helperPath: string; helperSha256: string; commands: () => Promise<CaptureCommand[]>; remove: () => Promise<void> }> {
  const directory = realpathSync(await mkdtemp(join(tmpdir(), "scribe-forged-window-")));
  const helperPath = join(directory, "forged-window-helper");
  const logPath = join(directory, "commands.ndjson");
  const script = `#!${process.execPath}
const fs = require("node:fs");
const logPath = ${JSON.stringify(logPath)};
const start = { hostTimeNanoseconds: "1000000000", microphonePrerollNanoseconds: "0", systemPrerollNanoseconds: "0" };
let pending = Buffer.alloc(0);
function meta(value) {
  const body = Buffer.from(JSON.stringify(value));
  const head = Buffer.alloc(5);
  head.writeUInt32BE(body.length + 1);
  head[4] = 1;
  process.stdout.write(Buffer.concat([head, body]));
}
process.stdin.on("data", part => {
  pending = Buffer.concat([pending, part]);
  while (pending.length >= 4 && pending.length >= pending.readUInt32BE(0) + 4) {
    const length = pending.readUInt32BE(0);
    const value = JSON.parse(pending.subarray(5, length + 4).toString("utf8"));
    pending = pending.subarray(length + 4);
    if (value.type === "start" || value.type === "startRenewable") {
      fs.appendFileSync(logPath, JSON.stringify({
        type: value.type, application: value.application, processID: value.processID,
        windowID: value.windowID, hasTitle: Object.prototype.hasOwnProperty.call(value, "title"),
      }) + "\\n");
      meta({ type: "ready", start });
    } else if (value.type === "stop") {
      meta({ type: "stopped", request: value.request, completion: null });
      process.exit(0);
    }
  }
});
`;
  await writeFile(helperPath, script, { mode: 0o700 });
  chmodSync(helperPath, 0o700);
  const helperSha256 = createHash("sha256").update(await readFile(helperPath)).digest("hex");
  return {
    helperPath, helperSha256,
    commands: async () => {
      try {
        return (await readFile(logPath, "utf8")).split("\n").filter(Boolean).map(line => JSON.parse(line) as CaptureCommand);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
      }
    },
    remove: () => rm(directory, { recursive: true, force: true }),
  };
}

function wire(recorder: DesktopProviderRecorder) {
  type Main = ConstructorParameters<typeof DesktopProviderRecorderIpc>[0];
  type Event = Parameters<Parameters<Main["handle"]>[1]>[0];
  let handler: Parameters<Main["handle"]>[1] | undefined;
  const receive = new Set<(value: unknown) => void>();
  const frame = { url: "app://cosmas/provider.html" };
  const event: Event = { sender: { id: 7, mainFrame: frame }, senderFrame: frame };
  const boundary = new DesktopProviderRecorderIpc({
    handle: (_channel, fn) => { handler = fn; }, removeHandler: () => { handler = undefined; },
  }, {
    id: 7, mainFrame: frame, isDestroyed: () => false,
    send: (_channel, value) => { for (const listener of receive) listener(structuredClone(value)); },
    on: () => undefined, removeListener: () => undefined,
  }, recorder);
  boundary.install();
  const port = {
    request: (value: unknown) => handler!(event, structuredClone(value)),
    subscribe: (listener: (value: unknown) => void) => { receive.add(listener); return () => receive.delete(listener); },
  };
  return { port, boundary };
}

function flatten(value: unknown, out: unknown[]): void {
  if (value && typeof value === "object" && "strings" in value && "values" in value) {
    const template = value as { strings: readonly string[]; values: readonly unknown[] };
    template.strings.forEach((part, index) => {
      out.push(part);
      if (index < template.values.length) flatten(template.values[index], out);
    });
    return;
  }
  if (Array.isArray(value)) { for (const item of value) flatten(item, out); return; }
  out.push(value);
}

function disabledFlag(flat: readonly unknown[], testId: string): boolean | "absent" {
  const start = flat.findIndex(item => typeof item === "string" && item.includes(`data-testid="${testId}"`));
  if (start < 0) return "absent";
  for (let index = start; index < flat.length; index += 1) {
    const item = flat[index];
    if (typeof item === "string" && item.includes("?disabled")) return flat[index + 1] === true;
  }
  return "absent";
}

function recordingScreen(binding: ProviderCaptureBinding): { callSelected: boolean; startDisabled: boolean | "absent"; resumeDisabled: boolean | "absent" } {
  const previous = globalThis.window;
  globalThis.window = { innerHeight: 900 } as Window & typeof globalThis;
  try {
    const app = new CaptureApp();
    Object.defineProperty(app, "isConnected", { configurable: true, value: false });
    app.bindProvider(binding);
    const rendered = app.render() as { strings: readonly string[]; values: readonly unknown[] };
    const flat: unknown[] = [];
    flatten(rendered, flat);
    return {
      callSelected: flat.includes("Call selected"),
      startDisabled: disabledFlag(flat, "record-button"),
      resumeDisabled: disabledFlag(flat, "resume-recording"),
    };
  } finally { globalThis.window = previous; }
}

const workspaceId = "10000000-0000-4000-8000-000000000001";
const recoveryScope = "20000000-0000-4000-8000-000000000002";

async function fixture() {
  const nativeAvailability = vi.spyOn(NativeProcessPCMDriver.prototype, "getAvailability").mockResolvedValue(true);
  const nativeStart = vi.spyOn(NativeProcessPCMDriver.prototype, "start").mockImplementation(() => {
    throw new Error("Native I/O deliberately excluded until this test installs its pipe helper");
  });
  const directory = await mkdtemp(join(realpathSync(tmpdir()), "scribe-desktop-provider-"));
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt", "wrapKey", "unwrapKey"]);
  const server = createMockBffServer();
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const bff = new HttpCaptureBff((url, init) => fetch(typeof url === "string" ? new URL(url, origin) : url, init));
  const person = { appointment_id: "invented-desktop-appointment", practitioner_id: "invented-creator", patient_id: "invented-patient" };
  const consent = await bff.createConsent({ ...person, participant_regions: ["US-NY"], modality: "in_person", method: "verbal_attestation",
    all_parties_consented: true, granted_at: new Date().toISOString() }, { idempotencyKey: "provider-invented-consent" });
  const session = await bff.createSession({ ...person, consent_record_id: consent.id, modality: "in_person" }, { idempotencyKey: "provider-invented-session" });
  const grant = { captureSessionId: session.id, actorId: "invented-creator", consentRecordId: consent.id,
    consentStatus: "granted", sessionStatus: "authorized", source: "desktop_companion", sourceLeaseId: "invented-desktop-source" } as const;
  const store = await DurableDesktopRecordStore.open({ directory, recoveryScope, workspaceId, key });
  const owned: DesktopProviderRecorder[] = [];
  const indicator = new InMemoryRecordingIndicator();
  const abort = new AbortController();
  const authority = vi.fn(async () => {
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    return { schemaVersion: 1 as const, decision: "authorized" as const, ...grant, issuedAt: new Date().toISOString(), expiresAt,
      captureCapability: { capabilityId: crypto.randomUUID(), secret: "your-invented-start-capability", expiresAt } };
  });
  const originalCapabilities = await bff.getCapabilities(session.id);
  vi.spyOn(bff, "getCapabilities").mockResolvedValue({ ...originalCapabilities, target_chunk_duration_ms: 100 });
  const flowStore = new DurableDesktopFlowStore(store.namespace("flow"));
  const options: DesktopProviderRecorderOptions = {
    enabled: true, sessionId: session.id, signal: abort.signal, createBff: () => bff,
    authorizePreparation: async () => ({ sessionId: session.id, status: "created" }),
    authorizeMount: async () => ({ grant, status: "created" }), authority: { authorizeStart: authority },
    indicator, flowStore, createSessionKey: flowStore.createSessionKey,
    storageCapacity: { availableBytes: async () => 10_000_000_000 },
    queueStorage: new DurableDesktopQueueStorage(store.namespace(`queue:${session.id}`), session.id),
    coverage: new DurableDesktopCoverage(store.namespace("coverage"), session.id),
    uploadTarget: new HttpCiphertextUploadTarget([origin]),
    native: { helperPath: "/unused-native-ordering-fixture", helperSha256: "0".repeat(64),
      getProcessFence: () => { throw new Error("compiled fixture coordinator required"); },
      isSessionActive: () => !abort.signal.aborted },
    selectWindow: async () => ({ application: "com.google.Chrome" as const, processID: 1, windowID: 1 }),
    release: async () => { store.close(); }, retireSource: vi.fn(async () => undefined),
  };
  return { options, abort, authority, session, nativeStart, nativeAvailability, flowStore,
    open: async (overrides: Partial<DesktopProviderRecorderOptions> = {}) => {
      const recorder = await DesktopProviderRecorder.open({ ...options, ...overrides });
      owned.push(recorder);
      return recorder;
    },
    close: async () => {
      for (const recorder of owned) await recorder.deactivate().catch(() => undefined);
      store.close();
      nativeAvailability.mockRestore();
      nativeStart.mockRestore();
      if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      await rm(directory, { recursive: true, force: true });
    } };
}

describe("forged Chrome Meet window title", () => {
  const closers: (() => Promise<void> | void)[] = [];
  afterEach(async () => {
    vi.useRealTimers();
    for (const close of closers.splice(0).reverse()) await close();
  });

  async function openForged(pageTitle: string, options: { inheritRecommendation?: boolean; selectTimes?: number } = {}) {
    const helper = await captureHelper();
    closers.push(helper.remove);
    const windows = forgedChromeWindows(pageTitle);
    const list = vi.fn(async () => windows.map(row => ({ ...row })));
    const f = await fixture();
    closers.push(() => f.close());
    f.nativeStart.mockRestore();
    const mount = vi.fn(f.options.authorizeMount);
    const native = {
      ...f.options.native,
      helperPath: helper.helperPath,
      helperSha256: helper.helperSha256,
      getProcessFence: () => ({ epoch: crypto.randomUUID(), coordinatorDevice: "1", coordinatorInode: "2", captureDevice: "1", captureInode: "3" }),
    };
    let handoff: Partial<DesktopProviderRecorderOptions> = {};
    if (options.inheritRecommendation) {
      const inputs = { getSnapshot: () => ({ status: "ready", inputDevices: [], selectedInputId: null, microphone: null }),
        subscribe: () => () => undefined, startCheck: async () => undefined, close: async () => undefined } as unknown as NativeMicrophoneInputService;
      const preflight = new DesktopAudioPreflight(inputs, async () => windows);
      const port = await preflight.open(new AbortController().signal);
      await port.selectDesktopAudio!("meeting");
      await port.close();
      handoff = { meetingWindowChoices: () => preflight.meetingWindowChoices, selectedMeetingWindowId: () => preflight.selectedMeetingWindowId };
    }
    const recorder = await f.open({ prepareInBackground: true, listMeetingWindows: list, authorizeMount: mount, native, ...handoff });
    await vi.waitFor(() => expect(recorder.snapshot.desktop?.phase).toBe("ready"));
    for (let time = 0; time < (options.selectTimes ?? 0); time += 1) {
      const forgedTitle = windows[1]!.title;
      const selected = recorder.snapshot.desktop!.meetingWindows!.selectedId
        ?? recorder.snapshot.desktop!.meetingWindows!.windows.find(row => row.title === forgedTitle)!.id;
      await recorder.selectMeetingWindow(selected);
    }
    const link = wire(recorder);
    closers.push(() => link.boundary.dispose());
    const view = await connectDesktopRecorderView(link.port, f.session.id, f.abort.signal);
    closers.push(() => view.deactivate());
    return { f, recorder, view, list, mount, helper, windows };
  }

  async function outcome(started: Promise<void>, mount: ReturnType<typeof vi.fn>, authority: ReturnType<typeof vi.fn>,
    helper: { commands: () => Promise<CaptureCommand[]> }, windows: readonly NativeMeetingWindow[],
    screen: { callSelected: boolean; startDisabled: boolean | "absent"; resumeDisabled: boolean | "absent" },
    flow: DesktopProviderRecorderOptions["flowStore"]) {
    let rejected = false;
    try { await started; } catch { rejected = true; }
    const commands = await helper.commands();
    const saved = await flow.getActiveCaptureState();
    return {
      rejected,
      commands,
      nativeWouldCapture: commands.some(command => nativeIdentityWouldCapture(command, windows)),
      mountCalls: mount.mock.calls.length,
      authorityCalls: authority.mock.calls.length,
      phase: saved?.phase ?? null,
      ...screen,
    };
  }

  it.each([
    "Meet - abc-defg-hij",
    "Meet – abc-defg-hij",
    "Meet — abc-defg-hij",
    "Meet - abc-defg-hij - Google Chrome",
  ])("does not capture a unique Chrome window titled %s without an explicit choice", async pageTitle => {
    const { f, view, mount, helper, windows } = await openForged(pageTitle);
    const screen = recordingScreen({ ...view, sessionId: f.session.id, signal: f.abort.signal, languageMode: "english" } as ProviderCaptureBinding);
    const result = await outcome(view.controller.startRecording(), mount, f.authority, helper, windows, screen, f.options.flowStore);
    expect(result).toEqual({
      rejected: true, commands: [], nativeWouldCapture: false, mountCalls: 0, authorityCalls: 0, phase: "ready",
      callSelected: false, startDisabled: true, resumeDisabled: "absent",
    });
  });

  it("does not capture a preparation screen's recommended Chrome window without an explicit choice", async () => {
    const { f, view, mount, helper, windows } = await openForged("Meet - abc-defg-hij", { inheritRecommendation: true });
    const screen = recordingScreen({ ...view, sessionId: f.session.id, signal: f.abort.signal, languageMode: "english" } as ProviderCaptureBinding);
    const result = await outcome(view.controller.startRecording(), mount, f.authority, helper, windows, screen, f.options.flowStore);
    expect(result).toEqual({
      rejected: true, commands: [], nativeWouldCapture: false, mountCalls: 0, authorityCalls: 0, phase: "ready",
      callSelected: false, startDisabled: true, resumeDisabled: "absent",
    });
  });

  it("captures the same Chrome window only after an explicit choice, and native identity does not consult the title", async () => {
    const { f, recorder, view, mount, helper, windows } = await openForged("Meet - abc-defg-hij");
    const id = recorder.snapshot.desktop!.meetingWindows!.windows.find(row => row.title === windows[1]!.title)!.id;
    await view.controller.selectMeetingWindow!(id);
    let rejected = false;
    try { await view.controller.startRecording(); } catch { rejected = true; }
    const commands = await helper.commands();
    expect(rejected).toBe(false);
    expect(mount).toHaveBeenCalled();
    expect(f.authority).toHaveBeenCalled();
    expect(commands.map(command => ({ application: command.application, processID: command.processID, windowID: command.windowID, hasTitle: command.hasTitle }))).toEqual([
      { application: "com.google.Chrome", processID: forgedProcessID, windowID: forgedWindowID, hasTitle: false },
    ]);
    expect(commands.every(command => command.type === "start" || command.type === "startRenewable")).toBe(true);
    expect(nativeIdentityWouldCapture(commands[0]!, windows)).toBe(true);
  });

  it("does not resume an unused setup onto a unique forged Chrome title", async () => {
    const helper = await captureHelper();
    closers.push(helper.remove);
    const windows = forgedChromeWindows("Meet - abc-defg-hij");
    const f = await fixture();
    closers.push(() => f.close());
    f.nativeStart.mockRestore();
    const scheduled: { delay: number; fire: () => void }[] = [];
    const original = globalThis.setTimeout;
    const timer = vi.spyOn(globalThis, "setTimeout").mockImplementation((callback, delay, ...args) => {
      if (typeof callback === "function" && typeof delay === "number") scheduled.push({ delay, fire: () => Reflect.apply(callback, undefined, args) });
      return original(callback as TimerHandler, delay, ...args);
    });
    const mount = vi.fn(f.options.authorizeMount);
    let recorder: DesktopProviderRecorder;
    try {
      recorder = await f.open({
        listMeetingWindows: async () => windows.map(row => ({ ...row })), authorizeMount: mount,
        native: { ...f.options.native, helperPath: helper.helperPath, helperSha256: helper.helperSha256,
          getProcessFence: () => ({ epoch: crypto.randomUUID(), coordinatorDevice: "1", coordinatorInode: "2", captureDevice: "1", captureInode: "3" }) },
      });
    } finally { timer.mockRestore(); }
    const before = (await f.options.flowStore.getActiveCaptureState())!;
    const remaining = Date.parse(before.captureAuthorizedUntil!) - Date.now();
    const expiry = scheduled.find(item => item.delay >= remaining && item.delay <= remaining + 1_000);
    expect(expiry).toBeDefined();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse(before.captureAuthorizedUntil!) + 1);
    expiry!.fire();
    await vi.waitFor(() => expect(recorder.snapshot).toMatchObject({ state: "paused", statusCode: "capture_setup_expired", recordedChunks: 0 }));
    vi.setSystemTime(vi.getRealSystemTime());
    const link = wire(recorder);
    closers.push(() => link.boundary.dispose());
    const view = await connectDesktopRecorderView(link.port, f.session.id, f.abort.signal);
    closers.push(() => view.deactivate());
    const screen = recordingScreen({ ...view, sessionId: f.session.id, signal: f.abort.signal, languageMode: "english" } as ProviderCaptureBinding);
    const result = await outcome(view.controller.resumeRecording!(), mount, f.authority, helper, windows, screen, f.options.flowStore);
    expect(result).toEqual({
      rejected: true, commands: [], nativeWouldCapture: false, mountCalls: 0, authorityCalls: 0, phase: "paused",
      callSelected: false, startDisabled: true, resumeDisabled: true,
    });
  });
});
