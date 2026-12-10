import { afterEach, describe, expect, it, vi } from "vitest";
import {
  mountProviderApplication,
  providerSessionEmail,
  readProviderBuildDiagnostics,
  type ProviderApplicationHost,
  type ProviderSessionState,
} from "./application";
import { ProviderSetupRequired } from "./account-setup";
import { PROVIDER_SUPPORT_MAILTO } from "./provider-support";

vi.mock("./workspace", () => ({ mountProviderWorkspace: vi.fn(() => async () => undefined) }));
vi.mock("../../public/icon.svg?raw", () => ({ default: "" }));
vi.mock("./application.css", () => ({}));

class Surface extends EventTarget {
  innerHTML = ""; textContent = ""; dataset: Record<string, string> = {};
  hidden = false;
  classList = { add: vi.fn() }; style = { setProperty: vi.fn() }; private children = new Map<string, Surface>();
  querySelector(selector: string) {
    if (!this.children.has(selector)) this.children.set(selector, new Surface());
    return this.children.get(selector)!;
  }
  replaceChildren() {} setAttribute() {} getBoundingClientRect() { return { bottom: 0 }; }
  closest(selector: string) { return selector === "button[data-session-action]" ? this : null; }
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const dispose of cleanups.splice(0)) await dispose();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const settle = async () => { for (let i = 0; i < 100; i++) await Promise.resolve(); };
function click(root: Surface, action: string) {
  const button = new Surface();
  button.dataset.sessionAction = action;
  const event = new Event("click");
  Object.defineProperty(event, "target", { value: button });
  root.dispatchEvent(event);
}

type Session = {
  current: ProviderSessionState;
  getState?: () => Promise<ProviderSessionState>;
  signIn?: () => Promise<ProviderSessionState>;
  signOut?: () => Promise<ProviderSessionState>;
  observe?: (value: ProviderSessionState) => void;
};

async function fixture(session: Partial<Session> = {}, connect?: ProviderApplicationHost["connect"]) {
  vi.stubGlobal("Element", Surface);
  const documentSurface = Object.assign(new EventTarget(), {
    visibilityState: "visible",
    title: "Scribe S",
    querySelector: (selector: string) => {
      if (selector === 'meta[name="scribe-build-number"]') return { getAttribute: () => "42" };
      if (selector === 'meta[name="scribe-environment-marker"]') return { getAttribute: () => "S" };
      if (selector === 'meta[name="scribe-bundle-display-name"]') return { getAttribute: () => "Scribe S" };
      return null;
    },
  });
  vi.stubGlobal("document", documentSurface);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  const state: Session = {
    current: { phase: "signedOut", revision: crypto.randomUUID() },
    signIn: vi.fn(async () => {
      state.current = { phase: "ready", revision: crypto.randomUUID(),
        providerEmail: "pilot@example.test" };
      state.observe?.(state.current);
      return state.current;
    }),
    signOut: vi.fn(async () => {
      state.current = { phase: "signedOut", revision: crypto.randomUUID() };
      state.observe?.(state.current);
      return state.current;
    }),
    ...session,
  };
  const host: ProviderApplicationHost = {
    connect: connect ?? (async () => ({
      workspace: { signal: new AbortController().signal } as never,
      dispose: async () => undefined,
    })),
    openPracticeSetup: vi.fn(async () => undefined),
    session: {
      getState: state.getState ?? (async () => state.current),
      signIn: state.signIn!,
      signOut: state.signOut!,
      addListener: async (_name, listener) => {
        state.observe = listener;
        return { remove: async () => undefined };
      },
    },
  };
  const root = new Surface();
  cleanups.push(mountProviderApplication(root as unknown as HTMLElement, host));
  await settle();
  return { root, state, host };
}

describe("CTO-52b item 2 session check retries", () => {
  it("retries a failed session check twice with backoff before closing the workspace", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const revision = crypto.randomUUID();
    const ready = { phase: "ready" as const, revision };
    const getState = vi.fn(async () => {
      calls += 1;
      if (calls === 1) return ready;
      throw new Error("transient_session_fault");
    });
    const { root } = await fixture({
      current: ready,
      getState,
    });
    await settle();
    expect(root.querySelector("[data-session-title]").textContent).not.toBe("Session unavailable");
    click(root, "check");
    await vi.advanceTimersByTimeAsync(0);
    await settle();
    await vi.advanceTimersByTimeAsync(250);
    await settle();
    await vi.advanceTimersByTimeAsync(500);
    await settle();
    expect(calls).toBeGreaterThanOrEqual(4);
    expect(root.querySelector("[data-session-message]").textContent).toContain("Your recording so far is saved.");
  });
});

describe("CTO-52b item 4 contact support", () => {
  it("puts Get help and the build line on pre-sign-in unavailable screens", async () => {
    const { root } = await fixture({ current: { phase: "unavailable", revision: crypto.randomUUID() } });
    expect(root.querySelector("[data-session-recovery]").innerHTML).toContain(PROVIDER_SUPPORT_MAILTO);
    expect(root.querySelector("[data-session-recovery]").innerHTML).toContain("Get help");
    expect(root.querySelector("[data-session-diagnostics]").textContent).toContain("Build 42");
    expect(root.querySelector("[data-session-diagnostics]").textContent).toContain("S");
  });

  it("puts Get help and build line on Setup required", async () => {
    const { root } = await fixture({ current: { phase: "disabled", revision: crypto.randomUUID() } });
    expect(root.querySelector("[data-session-title]").textContent).toBe("Setup required");
    expect(root.querySelector("[data-session-recovery]").innerHTML).toContain("Get help");
    expect(root.querySelector("[data-session-recovery]").innerHTML).toContain("Try again");
    expect(root.querySelector("[data-session-diagnostics]").textContent).toContain("Build 42");
  });
});

describe("CTO-52b item 5 offline sign-out", () => {
  it("offers Stay signed in, mentions connection and saved recordings, and keeps the fence", async () => {
    const { root, state } = await fixture({
      current: { phase: "ready", revision: crypto.randomUUID(), providerEmail: "pilot@example.test" },
      signOut: vi.fn(async () => {
        state.current = { phase: "signOutPending", revision: crypto.randomUUID() };
        state.observe?.(state.current);
        throw new Error("native_auth_sign_out_pending");
      }),
    });
    click(root, "sign-out");
    await settle();
    expect(root.querySelector("[data-session-message]").textContent).toContain("Check your connection");
    expect(root.querySelector("[data-session-message]").textContent).toContain("Saved recordings are kept");
    expect(root.querySelector("[data-session-message]").textContent).toContain("Start over");
    expect(root.querySelector("[data-session-recovery]").innerHTML).toContain("Start over");
    expect(root.querySelector("[data-session-recovery]").innerHTML).toContain("Stay signed in");
    click(root, "stay-signed-in");
    await settle();
    expect(root.querySelector("[data-session-recovery]").innerHTML).toContain("Start over");
    expect(root.querySelector("[data-session-message]").textContent).toContain("Sign-out is still unfinished");
    expect(state.current.phase).toBe("signOutPending");
  });

  it("Stay signed in reopens the workspace when the local session is still ready", async () => {
    const revision = crypto.randomUUID();
    let connectCalls = 0;
    const ready = { phase: "ready" as const, revision, providerEmail: "pilot@example.test" };
    const { root, state } = await fixture({
      current: ready,
      signOut: vi.fn(async () => {
        // Offline failure keeps the local session ready; fence is only UI-side until native moves.
        throw new Error("native_auth_sign_out_pending");
      }),
      getState: vi.fn(async () => state.current),
    }, async signal => {
      connectCalls += 1;
      return { workspace: { signal } as never, dispose: async () => undefined };
    });
    await settle();
    const connectsAfterMount = connectCalls;
    click(root, "sign-out");
    await vi.waitFor(() => {
      expect(root.querySelector("[data-session-recovery]").innerHTML).toContain("Stay signed in");
    });
    expect(root.querySelector("[data-session-recovery]").innerHTML).toContain("Start over");
    state.current = ready;
    click(root, "stay-signed-in");
    await vi.waitFor(() => expect(connectCalls).toBeGreaterThan(connectsAfterMount));
  });
});

describe("CTO-52b item 12 unfinished pilot hand-off", () => {
  it("shows Signed in as email, Use a different account, and what is still missing", async () => {
    const connect = vi.fn(async () => { throw new ProviderSetupRequired("practice"); });
    const { root } = await fixture({
      current: { phase: "ready", revision: crypto.randomUUID(), providerEmail: "pilot@example.test" },
    }, connect);
    await settle();
    expect(root.querySelector("[data-session-message]").textContent).toContain("Signed in as pilot@example.test");
    expect(root.querySelector("[data-session-message]").textContent).toContain("Practice membership is still missing");
    expect(root.querySelector("[data-session-recovery]").innerHTML).toContain("Use a different account");
    expect(root.querySelector("[data-session-recovery]").innerHTML).toContain("Check access");
    expect(root.querySelector("[data-session-recovery]").innerHTML).toContain("Get help");
  });

  it("accepts only a plausible session email", () => {
    expect(providerSessionEmail("pilot@example.test")).toBe("pilot@example.test");
    expect(providerSessionEmail("not-an-email")).toBeUndefined();
    expect(readProviderBuildDiagnostics().displayName).toBeTruthy();
  });
});
