import type { StandaloneProviderNative } from "./native-plugin";
import { readProviderBuildDiagnostics } from "./application";
import { providerBuildLine, providerSupportHelpLink } from "./provider-support";
import { providerRuntimeProfile } from "./runtime-profile";

type Configuration = Awaited<ReturnType<StandaloneProviderNative["getProviderConfiguration"]>>;
interface StartupHost {
  configuration(): Promise<Configuration>;
  application(): Promise<{ mount(root: HTMLElement, configuration: Configuration): () => Promise<void> }>;
}

const busyEscapeAfterMs = 20_000;

/** Read-only startup. No workspace, session, recording or permission is opened
 * until both the packaged application and existing native configuration arrive. */
export function mountProviderStartup(root: HTMLElement, host: StartupHost): () => Promise<void> {
  let busy = false, closed = false, mounted = false, busyEscape = false;
  let closeApplication: (() => Promise<void>) | undefined;
  let busyEscapeTimer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  const clearBusyEscape = (): void => {
    busyEscape = false;
    if (busyEscapeTimer !== undefined) { clearTimeout(busyEscapeTimer); busyEscapeTimer = undefined; }
  };
  const diagnostics = (): string => {
    const { build, marker } = readProviderBuildDiagnostics();
    return `<p data-session-diagnostics>${providerBuildLine(build, marker)}</p>${providerSupportHelpLink()}`;
  };
  const show = (title: string, message: string, retry = false, cancel = false): void => {
    root.classList.add("provider-application");
    root.setAttribute("aria-busy", String(busy && !busyEscape));
    // Fixed local text only; no native error/configuration is inserted into HTML.
    root.innerHTML = `<header class="provider-session-header"><strong>Cosmaneura Scribe</strong></header>
      <section class="provider-session-status" aria-live="polite"><h1>${title}</h1><p>${message}</p>
      ${retry ? '<button data-session-action="retry-startup">Try again</button>' : ""}
      ${cancel ? '<button data-session-action="cancel-startup">Cancel</button>' : ""}
      ${diagnostics()}</section>`;
  };
  const start = async (): Promise<void> => {
    if ((busy && !busyEscape) || closed || mounted) return;
    const started = ++generation;
    busy = true; clearBusyEscape();
    busyEscapeTimer = setTimeout(() => {
      if (closed || !busy || started !== generation) return;
      busyEscape = true;
      show("Opening Scribe", "Still preparing your workspace…", true, true);
    }, busyEscapeAfterMs);
    show("Opening Scribe", "Preparing your workspace…");
    try {
      const [configuration, application] = await Promise.all([host.configuration(), host.application()]);
      if (closed || started !== generation) return;
      if (!configuration.enabled) {
        busy = false; clearBusyEscape();
        show("Setup required", "Scribe is not enabled for this build.", true);
        return;
      }
      const profile = providerRuntimeProfile(configuration.profile);
      if (configuration.coreOrigin !== profile.coreOrigin
        || configuration.uploadOrigins.length !== 1
        || !/^https:\/\/[a-z0-9]{3,24}\.blob\.core\.windows\.net$/u.test(configuration.uploadOrigins[0]!)) {
        throw new Error("provider_configuration_unavailable");
      }
      // Once mounting begins, an exception may leave an application owner.
      // Retrying setup is safe only before this boundary.
      mounted = true;
      root.removeEventListener("click", clicked);
      clearBusyEscape();
      closeApplication = application.mount(root, configuration);
    } catch {
      if (!closed && started === generation) {
        busy = false; clearBusyEscape();
        show("Scribe could not open", mounted
          ? "Close Scribe and reopen it. Your saved recordings are retained."
          : "Try opening it again. Your saved recordings are retained.", !mounted);
      }
    } finally {
      if (started === generation) {
        busy = false;
        if (!mounted) clearBusyEscape();
      }
    }
  };
  const clicked = (event: Event): void => {
    if (!(event.target instanceof Element)) return;
    const action = event.target.closest<HTMLButtonElement>("button[data-session-action]")?.dataset.sessionAction;
    if (action === "retry-startup") void start();
    else if (action === "cancel-startup" && busyEscape) {
      generation += 1;
      busy = false; clearBusyEscape();
      show("Opening canceled", "Startup was canceled. Your saved recordings are retained.", true);
    }
  };
  root.addEventListener("click", clicked);
  void start();
  // Mark closed synchronously, including before a pending native read/import
  // finishes. A late reply cannot create an owner in a departed page.
  return async () => {
    closed = true; generation += 1; clearBusyEscape();
    root.removeEventListener("click", clicked);
    await closeApplication?.();
  };
}
