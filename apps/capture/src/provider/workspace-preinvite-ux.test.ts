import { Surface } from "./test-workspace-surface";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mountProviderWorkspace, type ProviderWorkspaceHost } from "./workspace";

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

const disposers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const dispose of disposers.splice(0)) await dispose();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("CTO-52b item 7 and 8 workspace UX", () => {
  it("exposes Cancel after 20s of busy without offering recording abort copy", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("Element", Surface);
    vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible" }));
    vi.stubGlobal("ResizeObserver", class { observe(): void {} disconnect(): void {} });
    const root = new Surface();
    let resolveList!: (value: never[]) => void;
    const host: ProviderWorkspaceHost = {
      signal: new AbortController().signal,
      listEncounters: () => new Promise<never[]>(resolve => { resolveList = resolve; }),
      openEncounter: vi.fn(),
      createEncounter: vi.fn(),
    };
    const dispose = mountProviderWorkspace(root as unknown as HTMLElement, host);
    disposers.push(dispose);
    await Promise.resolve();
    await Promise.resolve();
    const progress = root.querySelector("[data-workspace-progress]")!;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(progress.innerHTML).toContain("Cancel");
    expect(progress.innerHTML).toContain("Back");
    expect(progress.innerHTML).not.toContain("Stop it in the native app");
    expect(progress.innerHTML).not.toContain("recording is not interrupted");
    resolveList([]);
  });
});
