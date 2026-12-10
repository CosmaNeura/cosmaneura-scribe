import { afterEach, describe, expect, it, vi } from "vitest";
import { mountProviderApplication, type ProviderApplicationHost, type ProviderSessionState } from "./application";
import { ProviderSetupRequired } from "./account-setup";

vi.mock("./workspace", () => ({ mountProviderWorkspace: vi.fn(() => async () => undefined) }));
vi.mock("../../public/icon.svg?raw", () => ({ default: "" }));
vi.mock("./application.css", () => ({}));

class Surface extends EventTarget {
  innerHTML = ""; textContent = ""; dataset: Record<string, string> = {};
  hidden = false;
  classList = { add: vi.fn() }; style = { setProperty: vi.fn() }; private children = new Map<string, Surface>();
  private attrs = new Map<string, string>();
  querySelector(selector: string) {
    if (!this.children.has(selector)) this.children.set(selector, new Surface());
    return this.children.get(selector)!;
  }
  replaceChildren() {}
  setAttribute(name: string, value: string) { this.attrs.set(name, value); }
  getAttribute(name: string) { return this.attrs.get(name) ?? null; }
  getBoundingClientRect() { return { bottom: 0 }; }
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
  vi.stubGlobal("document", Object.assign(new EventTarget(), {
    visibilityState: "visible",
    title: "Scribe S",
    querySelector: (selector: string) => {
      if (selector === 'meta[name="scribe-build-number"]') return { getAttribute: () => "42" };
      if (selector === 'meta[name="scribe-environment-marker"]') return { getAttribute: () => "S" };
      if (selector === 'meta[name="scribe-bundle-display-name"]') return { getAttribute: () => "Scribe S" };
      return null;
    },
  }));
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  const state: Session = {
    current: { phase: "signedOut", revision: crypto.randomUUID() },
    signIn: vi.fn(async () => {
      state.current = { phase: "ready", revision: crypto.randomUUID(), providerEmail: "pilot@example.test" };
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

describe("CTO-52c #588 follow-ups application", () => {
  it("clamps operations so a canceled action cannot unlock the next busy action", async () => {
    vi.useFakeTimers();
    const releases: Array<() => void> = [];
    let signIns = 0;
    const { root, state } = await fixture({
      current: { phase: "signedOut", revision: crypto.randomUUID() },
      signIn: vi.fn(async () => {
        signIns += 1;
        await new Promise<void>(resolve => { releases.push(resolve); });
        state.current = { phase: "ready", revision: crypto.randomUUID(), providerEmail: "pilot@example.test" };
        state.observe?.(state.current);
        return state.current;
      }),
    });
    try {
      click(root, "sign-in");
      await settle();
      await vi.advanceTimersByTimeAsync(20_000);
      await settle();
      expect(root.querySelector("[data-session-recovery]").innerHTML).toContain("Cancel");
      click(root, "cancel-busy");
      await settle();
      expect(root.querySelector("[data-session-message]").textContent).toContain("canceled");
      // Start a second action while the canceled sign-in is still unfinished.
      click(root, "sign-in");
      await settle();
      expect(signIns).toBe(2);
      expect(releases).toHaveLength(2);
      // Late finish of the canceled sign-in must not clear the new busy state.
      releases[0]!();
      await settle();
      await vi.advanceTimersByTimeAsync(20_000);
      await settle();
      expect(root.querySelector("[data-session-recovery]").innerHTML).toContain("Cancel");
    } finally {
      for (const release of releases) release();
      await settle();
    }
  });

  it("overlapping uncancelled actions both decrement so busy clears", async () => {
    vi.useFakeTimers();
    const releases: Array<() => void> = [];
    let signIns = 0;
    const { root, state } = await fixture({
      current: { phase: "signedOut", revision: crypto.randomUUID() },
      signIn: vi.fn(async () => {
        signIns += 1;
        await new Promise<void>(resolve => { releases.push(resolve); });
        state.current = { phase: "ready", revision: crypto.randomUUID(), providerEmail: "pilot@example.test" };
        state.observe?.(state.current);
        return state.current;
      }),
    });
    try {
      click(root, "sign-in");
      await settle();
      expect(signIns).toBe(1);
      await vi.advanceTimersByTimeAsync(20_000);
      await settle();
      expect(root.querySelector("[data-session-recovery]").innerHTML).toContain("Cancel");
      // Second action via escape — no Cancel — so both share the epoch and both decrement.
      click(root, "sign-in");
      await settle();
      expect(signIns).toBe(2);
      expect(releases).toHaveLength(2);
      releases[0]!();
      await settle();
      // First finish leaves the second still busy.
      expect(root.getAttribute("aria-busy")).toBe("true");
      releases[1]!();
      await settle();
      expect(root.getAttribute("aria-busy")).toBe("false");
      expect(root.querySelector("[data-session-recovery]").innerHTML).not.toContain("Cancel");
    } finally {
      for (const release of releases) release();
      await settle();
    }
  });

  it("renders a script-bearing name as escaped text in the account line", async () => {
    const connect = vi.fn(async () => { throw new ProviderSetupRequired("practice"); });
    const { root } = await fixture({
      current: {
        phase: "ready",
        revision: crypto.randomUUID(),
        providerDisplayName: "Dr <script>alert(1)</script>",
      },
    }, connect);
    await settle();
    const recovery = root.querySelector("[data-session-recovery]").innerHTML;
    expect(recovery).toContain("Signed in as Dr &lt;script&gt;alert(1)&lt;/script&gt;.");
    expect(recovery).not.toContain("<script>alert(1)</script>");
    expect(root.querySelector("[data-session-message]").textContent).toContain("Signed in as Dr <script>alert(1)</script>.");
  });
});
