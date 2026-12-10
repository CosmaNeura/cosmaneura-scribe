import { setImmediate } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mountProviderStartup } from "./startup";
import { PROVIDER_SUPPORT_MAILTO } from "./provider-support";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("CTO-52b item 4 and 8 startup screens", () => {
  it("adds Try again, Get help, and the build line on Setup required", async () => {
    vi.stubGlobal("document", {
      title: "Scribe S",
      querySelector: (selector: string) => {
        if (selector === 'meta[name="scribe-build-number"]') return { getAttribute: () => "7" };
        if (selector === 'meta[name="scribe-environment-marker"]') return { getAttribute: () => "S" };
        if (selector === 'meta[name="scribe-bundle-display-name"]') return { getAttribute: () => "Scribe S" };
        return null;
      },
    });
    const root = { classList: { add: vi.fn() }, setAttribute: vi.fn(),
      addEventListener: vi.fn(), removeEventListener: vi.fn(), innerHTML: "" };
    const mount = vi.fn(() => async () => {});
    const close = mountProviderStartup(root as unknown as HTMLElement, {
      configuration: async () => ({ enabled: false, coreOrigin: "https://staging-app.cosmaneura.com",
        uploadOrigins: ["https://syntheticfixture.blob.core.windows.net"], profile: "core-staging-personal-v1" }),
      application: async () => ({ mount }),
    });
    await setImmediate();
    expect(mount).not.toHaveBeenCalled();
    expect(root.innerHTML).toContain("Setup required");
    expect(root.innerHTML).toContain("Try again");
    expect(root.innerHTML).toContain(PROVIDER_SUPPORT_MAILTO);
    expect(root.innerHTML).toContain("Get help");
    expect(root.innerHTML).toContain("Build 7");
    await close();
  });

  it("shows Cancel after about 20 seconds of a stalled startup", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("document", {
      title: "Scribe S",
      querySelector: () => null,
    });
    const root = { classList: { add: vi.fn() }, setAttribute: vi.fn(),
      addEventListener: vi.fn(), removeEventListener: vi.fn(), innerHTML: "" };
    let release!: () => void;
    const pending = new Promise<never>(() => { /* stalled */ });
    const close = mountProviderStartup(root as unknown as HTMLElement, {
      configuration: () => pending as never,
      application: () => new Promise(resolve => { release = () => resolve({ mount: () => async () => {} }); }),
    });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(root.innerHTML).toContain("Cancel");
    expect(root.innerHTML).toContain("Try again");
    expect(root.innerHTML).toContain("Get help");
    void release;
    await close();
  });
});
