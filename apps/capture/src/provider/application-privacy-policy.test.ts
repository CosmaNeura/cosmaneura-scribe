import { afterEach, describe, expect, it, vi } from "vitest";
import { mountProviderApplication, type ProviderApplicationHost } from "./application";
import type { ProviderSessionState } from "./native-plugin";

vi.mock("./workspace", () => ({ mountProviderWorkspace: vi.fn(() => async () => undefined) }));

class Surface extends EventTarget {
  readonly nodes = new Map<string, Surface>();
  readonly dataset: Record<string, string> = {};
  readonly classList = { add: vi.fn() }; readonly style = { setProperty: vi.fn() };
  textContent = ""; markup = "";
  set innerHTML(value: string) {
    this.markup = value;
    for (const name of ["session-actions", "session-title", "session-message", "session-recovery", "provider-workflow", "provider-name"]) {
      if (value.includes(`data-${name}`)) this.nodes.set(`[data-${name}]`, new Surface());
    }
    if (value.includes('class="provider-session-header"')) this.nodes.set(".provider-session-header", new Surface());
    if (value.includes("provider-account-menu")) this.nodes.set(".provider-account-menu", new Surface());
  }
  get innerHTML() { return this.markup; }
  querySelector(selector: string) { return this.nodes.get(selector) ?? null; }
  setAttribute() {}
  getBoundingClientRect() { return { bottom: 0 }; }
  replaceChildren() { this.markup = ""; }
  closest(selector: string) { return selector === "button[data-session-action]" ? this : null; }
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const dispose of cleanups.splice(0)) await dispose();
  vi.unstubAllGlobals();
});

async function fixture(withPrivacy: boolean) {
  vi.stubGlobal("Element", Surface);
  vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible", body: new Surface() }));
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  let state: ProviderSessionState = { phase: "ready", revision: crypto.randomUUID() };
  let observe!: (value: ProviderSessionState) => void;
  const openPrivacyPolicy = vi.fn(async () => undefined);
  const host: ProviderApplicationHost = {
    connect: vi.fn(async (signal: AbortSignal) => ({
      dispose: async () => undefined,
      workspace: { signal, listEncounters: vi.fn(), openEncounter: vi.fn(), createEncounter: vi.fn() },
    })),
    ...(withPrivacy ? { openPrivacyPolicy } : {}),
    session: {
      getState: async () => state,
      signIn: async () => { state = { phase: "ready", revision: crypto.randomUUID() }; observe(state); return state; },
      signOut: async () => { state = { phase: "signedOut", revision: crypto.randomUUID() }; observe(state); return state; },
      addListener: async (_name, listener) => { observe = listener; return { remove: async () => undefined }; },
    },
  };
  const root = new Surface();
  cleanups.push(mountProviderApplication(root as unknown as HTMLElement, host));
  const settle = async () => { for (let i = 0; i < 50; i++) await Promise.resolve(); };
  const click = async (action: string) => {
    const target = new Surface(); target.dataset.sessionAction = action;
    const event = new Event("click"); Object.defineProperty(event, "target", { value: target });
    root.dispatchEvent(event); await settle();
  };
  await settle();
  return { root, click, openPrivacyPolicy, actions: () => root.querySelector("[data-session-actions]")! };
}

describe("Account menu Privacy Policy", () => {
  it("shows Privacy Policy next to Get help when openPrivacyPolicy is wired", async () => {
    const f = await fixture(true);
    const menu = f.actions().innerHTML;
    expect(menu).toContain('data-session-action="privacy-policy"');
    expect(menu).toContain("Privacy Policy");
    expect(menu).toContain("Sign out");
    expect(menu).toContain("Get help");
    expect(menu.indexOf("Privacy Policy")).toBeLessThan(menu.indexOf("Get help"));
  });

  it("omits Privacy Policy when the in-app opener is absent", async () => {
    const f = await fixture(false);
    expect(f.actions().innerHTML).not.toContain("privacy-policy");
    expect(f.actions().innerHTML).not.toContain("Privacy Policy");
  });

  it("opens Privacy Policy through the host in-app opener (SFSafariViewController path)", async () => {
    const f = await fixture(true);
    await f.click("privacy-policy");
    expect(f.openPrivacyPolicy).toHaveBeenCalledOnce();
    expect(f.openPrivacyPolicy).toHaveBeenCalledWith(expect.any(AbortSignal));
  });
});
