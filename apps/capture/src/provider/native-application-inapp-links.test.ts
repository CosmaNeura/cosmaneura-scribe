import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const openProviderCore = vi.hoisted(() => vi.fn(async () => undefined));
const getState = vi.hoisted(() => vi.fn(async (): Promise<{
  phase: string; revision: string; accountIdentitySHA256?: string;
}> => ({ phase: "ready", revision: "rev-inapp" })));
let captured: {
  openPracticeSetup?: (signal: AbortSignal) => Promise<void>;
  openDashboard?: (signal: AbortSignal) => Promise<void>;
  openPrivacyPolicy?: (signal: AbortSignal) => Promise<void>;
} | undefined;

vi.mock("@capacitor/core", () => ({
  Capacitor: { isNativePlatform: () => true, getPlatform: () => "ios", isPluginAvailable: () => true },
}));
vi.mock("@cosmaneura-scribe/capacitor-secure-queue", () => ({
  SecureQueue: {
    migrateAccounts: vi.fn(async () => undefined),
    rememberedAccount: vi.fn(async () => ({})),
    setActiveWriteAccount: vi.fn(async () => undefined),
    rememberAccount: vi.fn(async () => undefined),
    list: vi.fn(async () => ({ keys: [] })),
    delete: vi.fn(async () => undefined),
    wipeAccount: vi.fn(async () => ({ cleared: 0, remaining: 0 })),
  },
}));
vi.mock("./native-backend", () => ({
  connectNativeProviderIOSBackend: vi.fn(),
}));
vi.mock("./application", () => ({
  mountProviderApplication: vi.fn((_r: unknown, host: {
    openPracticeSetup?: (signal: AbortSignal) => Promise<void>;
    openDashboard?: (signal: AbortSignal) => Promise<void>;
    openPrivacyPolicy?: (signal: AbortSignal) => Promise<void>;
  }) => {
    captured = host;
    return async () => undefined;
  }),
}));
vi.mock("./ios-host", () => ({ createProviderIOSHost: vi.fn(() => ({})) }));
vi.mock("./native-plugin", () => ({
  nativeProviderPlugin: { getState, openProviderCore },
}));
vi.mock("./recording-open", () => ({ subscribeIOSRecordingOpen: vi.fn() }));
vi.mock("./native-cancellation", () => ({ nativeScribeCancellation: () => undefined }));
vi.mock("./native-activation", () => ({ activateNativeScribe: vi.fn() }));
vi.mock("./purge-local-clinical", () => ({
  clinicalStoresFromKeys: vi.fn(() => []), purgeLocalClinicalData: vi.fn(),
}));

import { mountNativeProviderIOSApplication } from "./native-application";

function mount() {
  mountNativeProviderIOSApplication({} as HTMLElement, {
    profile: "core-staging-personal-v1", uploadTarget: {} as never,
    core: { createEncounter: vi.fn(), openEncounter: vi.fn() },
  });
}

describe("native-application in-app Core links", () => {
  const openSpy = vi.fn(() => null);

  beforeEach(() => {
    captured = undefined;
    vi.clearAllMocks();
    openSpy.mockReset();
    openSpy.mockImplementation(() => null);
    vi.stubGlobal("window", { open: openSpy });
    getState.mockResolvedValue({ phase: "ready", revision: "rev-inapp" });
    openProviderCore.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("Complete practice setup routes to native openProviderCore (onboarding), never window.open", async () => {
    mount();
    expect(captured?.openPracticeSetup).toEqual(expect.any(Function));
    await captured!.openPracticeSetup!(new AbortController().signal);
    expect(openProviderCore).toHaveBeenCalledOnce();
    expect(openProviderCore).toHaveBeenCalledWith({ destination: "onboarding" });
    expect(openSpy).not.toHaveBeenCalled();
  });

  it("Open dashboard routes to native openProviderCore (notes), never window.open", async () => {
    mount();
    expect(captured?.openDashboard).toEqual(expect.any(Function));
    await captured!.openDashboard!(new AbortController().signal);
    expect(openProviderCore).toHaveBeenCalledOnce();
    expect(openProviderCore).toHaveBeenCalledWith({ appointmentRef: null });
    expect(openSpy).not.toHaveBeenCalled();
  });

  it("practice setup and dashboard never invent an external-browser path", async () => {
    mount();
    const signal = new AbortController().signal;
    await captured!.openPracticeSetup!(signal);
    await captured!.openDashboard!(signal);
    expect(openProviderCore).toHaveBeenCalledTimes(2);
    expect(openSpy).not.toHaveBeenCalled();
    // Exact native payloads only — no window.open / external-browser fields.
    expect(openProviderCore.mock.calls).toEqual([
      [{ destination: "onboarding" }],
      [{ appointmentRef: null }],
    ]);
  });

  it("Privacy Policy routes to openProviderCore(privacy) for SFSafariViewController, never window.open", async () => {
    mount();
    expect(captured?.openPrivacyPolicy).toEqual(expect.any(Function));
    await captured!.openPrivacyPolicy!(new AbortController().signal);
    expect(openProviderCore).toHaveBeenCalledOnce();
    expect(openProviderCore).toHaveBeenCalledWith({ destination: "privacy" });
    expect(openSpy).not.toHaveBeenCalled();
  });
});
