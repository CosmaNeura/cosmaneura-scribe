import { afterEach, describe, expect, it, vi } from "vitest";
import {
  mountProviderApplication,
  readProviderBuildDiagnostics,
  type ProviderApplicationHost,
  type ProviderSessionState,
} from "./application";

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
  signIn: () => Promise<ProviderSessionState>;
  signOut: () => Promise<ProviderSessionState>;
  observe?: (value: ProviderSessionState) => void;
};

async function fixture(session: Partial<Session> = {}) {
  vi.stubGlobal("Element", Surface);
  const documentSurface = Object.assign(new EventTarget(), {
    visibilityState: "visible",
    title: "Scribe S",
    querySelector: (selector: string) => {
      if (selector === 'meta[name="scribe-build-number"]') {
        return { getAttribute: () => "42" };
      }
      if (selector === 'meta[name="scribe-environment-marker"]') {
        return { getAttribute: () => "S" };
      }
      if (selector === 'meta[name="scribe-bundle-display-name"]') {
        return { getAttribute: () => "Scribe S" };
      }
      return null;
    },
  });
  vi.stubGlobal("document", documentSurface);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  const state: Session = {
    current: { phase: "signedOut", revision: crypto.randomUUID() },
    signIn: vi.fn(async () => {
      state.current = { phase: "ready", revision: crypto.randomUUID() };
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
    connect: async () => ({
      workspace: { signal: new AbortController().signal } as never,
      dispose: async () => undefined,
    }),
    session: {
      getState: async () => state.current,
      signIn: state.signIn,
      signOut: state.signOut,
      addListener: async (_name, listener) => {
        state.observe = listener;
        return { remove: async () => undefined };
      },
    },
  };
  const root = new Surface();
  cleanups.push(mountProviderApplication(root as unknown as HTMLElement, host));
  await settle();
  return { root, state, host, documentSurface };
}

describe("readProviderBuildDiagnostics", () => {
  it("reads build number and S/P marker from stamped meta tags", () => {
    const doc = {
      title: "ignored",
      querySelector: (selector: string) => {
        const values: Record<string, string> = {
          'meta[name="scribe-build-number"]': "99",
          'meta[name="scribe-environment-marker"]': "P",
          'meta[name="scribe-bundle-display-name"]': "Scribe P",
        };
        return values[selector] ? { getAttribute: () => values[selector] } : null;
      },
    };
    expect(readProviderBuildDiagnostics(doc as never)).toEqual({ build: "99", marker: "P", displayName: "Scribe P" });
  });
});

describe("sign-in recovery screens", () => {
  it("shows Sign-in didn't finish with Sign in again after a cancelled sign-in", async () => {
    const { root, state } = await fixture({
      signIn: vi.fn(async () => {
        state.current = { phase: "signedOut", revision: crypto.randomUUID() };
        state.observe?.(state.current);
        throw new Error("native_auth_sign_in_failed");
      }),
    });
    click(root, "sign-in");
    await settle();
    expect(root.querySelector("[data-session-title]").textContent).toBe("Sign-in didn't finish");
    expect(root.querySelector("[data-session-message]").textContent).toContain("Sign-in didn't finish");
    expect(root.querySelector("[data-session-recovery]").innerHTML).toContain("Sign in again");
    expect(root.querySelector("[data-session-diagnostics]").textContent).toContain("Build 42");
    expect(root.querySelector("[data-session-diagnostics]").textContent).toContain("S");
    expect(root.querySelector("[data-session-diagnostics]").textContent).toContain("signin_unfinished");
  });

  it("keeps Sign in again available after a timed-out sign-in", async () => {
    const { root, state } = await fixture({
      signIn: vi.fn(async () => {
        state.current = { phase: "signedOut", revision: crypto.randomUUID() };
        state.observe?.(state.current);
        throw new Error("provider_session_sign_in_timeout");
      }),
    });
    click(root, "sign-in");
    await settle();
    expect(root.querySelector("[data-session-recovery]").innerHTML).toContain('data-session-action="sign-in"');
    expect(root.querySelector("[data-session-recovery]").innerHTML).toContain("Sign in again");
    expect(root.querySelector("[data-session-diagnostics]").textContent).toContain("signin_unfinished");
  });

  it("survives backgrounding during sign-in without stranding the recovery controls", async () => {
    let finish!: (error?: Error) => void;
    const pending = new Promise<ProviderSessionState>((_resolve, reject) => {
      finish = (error) => reject(error ?? new Error("native_auth_sign_in_failed"));
    });
    const { root, state, documentSurface } = await fixture({
      signIn: vi.fn(() => pending),
    });
    click(root, "sign-in");
    await settle();
    documentSurface.visibilityState = "hidden";
    documentSurface.dispatchEvent(new Event("visibilitychange"));
    documentSurface.visibilityState = "visible";
    documentSurface.dispatchEvent(new Event("visibilitychange"));
    state.current = { phase: "signedOut", revision: crypto.randomUUID() };
    state.observe?.(state.current);
    finish();
    await settle();
    expect(root.querySelector("[data-session-recovery]").innerHTML).toContain("Sign in again");
  });

  it("shows the real sign-out failure and Start over when offline sign-out fails", async () => {
    const { root, state } = await fixture({
      current: { phase: "ready", revision: crypto.randomUUID() },
      signOut: vi.fn(async () => {
        state.current = { phase: "signOutPending", revision: crypto.randomUUID() };
        state.observe?.(state.current);
        throw new Error("native_auth_sign_out_pending");
      }),
    });
    click(root, "sign-out");
    await settle();
    expect(root.querySelector("[data-session-title]").textContent).toBe("Sign-out needs attention");
    expect(root.querySelector("[data-session-message]").textContent).toContain("Check your connection");
    expect(root.querySelector("[data-session-message]").textContent).toContain("Saved recordings are kept");
    expect(root.querySelector("[data-session-recovery]").innerHTML).toContain("Start over");
    expect(root.querySelector("[data-session-recovery]").innerHTML).toContain("Stay signed in");
    expect(root.querySelector("[data-session-diagnostics]").textContent).toContain("signout_unconfirmed");
  });

  it("Start over clears a stranded signOutPending session when native recovers locally", async () => {
    const { root, state } = await fixture({
      current: { phase: "signOutPending", revision: crypto.randomUUID() },
      signOut: vi.fn(async () => {
        state.current = { phase: "signedOut", revision: crypto.randomUUID() };
        state.observe?.(state.current);
        return state.current;
      }),
    });
    expect(root.querySelector("[data-session-recovery]").innerHTML).toContain("Start over");
    click(root, "start-over");
    await settle();
    expect(root.querySelector("[data-session-message]").textContent).toContain("This device was cleared");
    expect(root.querySelector("[data-session-recovery]").innerHTML).toContain("Sign in again");
    expect(root.querySelector("[data-session-diagnostics]").textContent).toContain("start_over");
  });

  it("does not leave retries wedged after a hung sign-in is abandoned by the UI", async () => {
    let resolveFirst!: (value: ProviderSessionState) => void;
    const first = new Promise<ProviderSessionState>(resolve => { resolveFirst = resolve; });
    let calls = 0;
    const { root, state } = await fixture({
      signIn: vi.fn(() => {
        calls += 1;
        if (calls === 1) return first;
        state.current = { phase: "signedOut", revision: crypto.randomUUID() };
        state.observe?.(state.current);
        return Promise.reject(new Error("native_auth_sign_in_failed"));
      }),
    });
    click(root, "sign-in");
    await settle();
    // Abandon the hung call from the caller's perspective by resolving native to signedOut
    // and letting a second attempt proceed after the first settles as failed.
    state.current = { phase: "signedOut", revision: crypto.randomUUID() };
    state.observe?.(state.current);
    resolveFirst(state.current);
    await settle();
    click(root, "sign-in");
    await settle();
    expect(calls).toBe(2);
    expect(root.querySelector("[data-session-recovery]").innerHTML).toContain("Sign in again");
  });

  it("recovers a relaunch-while-blocked install once native reports signedOut", async () => {
    const { root, state } = await fixture({
      current: { phase: "signOutPending", revision: crypto.randomUUID() },
    });
    expect(root.querySelector("[data-session-recovery]").innerHTML).toContain("Start over");
    state.current = { phase: "signedOut", revision: crypto.randomUUID() };
    state.observe?.(state.current);
    await settle();
    expect(root.querySelector("[data-session-recovery]").innerHTML).toContain('data-session-action="sign-in"');
    expect(root.querySelector("[data-session-recovery]").innerHTML).not.toContain("Retry sign out");
  });
});

describe("pre-Clerk sign-in reason codes", () => {
  async function failWithReason(reasonCode: string) {
    const { root, state } = await fixture({
      signIn: vi.fn(async () => {
        state.current = { phase: "signedOut", revision: crypto.randomUUID(), reasonCode };
        state.observe?.(state.current);
        throw new Error("native_auth_sign_in_failed");
      }),
    });
    click(root, "sign-in");
    await settle();
    return root;
  }

  it("signin_keychain_write shows build/S/P diagnostics and Sign in again", async () => {
    const root = await failWithReason("signin_keychain_write");
    expect(root.querySelector("[data-session-title]").textContent).toBe("Sign-in didn't finish");
    expect(root.querySelector("[data-session-message]").textContent).toContain("couldn't secure this device");
    expect(root.querySelector("[data-session-recovery]").innerHTML).toContain("Sign in again");
    expect(root.querySelector("[data-session-recovery]").innerHTML).not.toContain("Retry sign out");
    expect(root.querySelector("[data-session-diagnostics]").textContent).toContain("Build 42");
    expect(root.querySelector("[data-session-diagnostics]").textContent).toContain("S");
    expect(root.querySelector("[data-session-diagnostics]").textContent).toContain("signin_keychain_write");
  });

  it("signin_config_invalid shows build/S/P diagnostics and Sign in again", async () => {
    const root = await failWithReason("signin_config_invalid");
    expect(root.querySelector("[data-session-message]").textContent).toContain("isn't configured");
    expect(root.querySelector("[data-session-recovery]").innerHTML).toContain("Sign in again");
    expect(root.querySelector("[data-session-recovery]").innerHTML).not.toContain("Retry sign out");
    expect(root.querySelector("[data-session-diagnostics]").textContent).toContain("signin_config_invalid");
  });

  it("signin_browser_unopened shows build/S/P diagnostics and Sign in again", async () => {
    const root = await failWithReason("signin_browser_unopened");
    expect(root.querySelector("[data-session-message]").textContent).toContain("sign-in window didn't open");
    expect(root.querySelector("[data-session-recovery]").innerHTML).toContain("Sign in again");
    expect(root.querySelector("[data-session-recovery]").innerHTML).not.toContain("Retry sign out");
    expect(root.querySelector("[data-session-diagnostics]").textContent).toContain("signin_browser_unopened");
  });

  it("signin_pre_callback_timeout shows build/S/P diagnostics and Sign in again", async () => {
    const root = await failWithReason("signin_pre_callback_timeout");
    expect(root.querySelector("[data-session-message]").textContent).toContain("secure window closed");
    expect(root.querySelector("[data-session-recovery]").innerHTML).toContain("Sign in again");
    expect(root.querySelector("[data-session-recovery]").innerHTML).not.toContain("Retry sign out");
    expect(root.querySelector("[data-session-diagnostics]").textContent).toContain("signin_pre_callback_timeout");
  });
});
