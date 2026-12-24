import type { PluginListenerHandle } from "@capacitor/core";
import { isUuid } from "../../../review-ui/src/contracts";
import { mountProviderWorkspace, type ProviderWorkspaceHost } from "./workspace";
import type { NativeProviderSession, ProviderSessionPhase, ProviderSessionState } from "./native-plugin";
import scribeIcon from "../../public/icon.svg?raw";
import "./application.css";
import { openCancellationDialog } from "./cancellation-dialog";
import type { CancellationReceipt, ScribeCancellation } from "./cancellation";
import { ProviderSetupRequired, type ProviderSetup } from "./account-setup";
import {
  ACCOUNT_SELF_DELETE_MESSAGES,
  clearCachedProviderPreferences,
  type AccountSelfDeleteClient,
} from "./account-self-delete";
import { mountAccountSelfDeleteDialog } from "./account-self-delete-dialog";
import { purgeLocalClinicalWithFlowDatabases } from "./purge-local-clinical";
import { providerBuildLine, providerSupportHelpLink } from "./provider-support";

export type { ProviderSessionState } from "./native-plugin";
export interface ProviderApplicationHost {
  readonly session: NativeProviderSession;
  /** Account-level authenticated request/status; independent of visit mounts. */
  readonly cancellation?: ScribeCancellation;
  /** Fixed native account-level destination; no URL is supplied by the UI. */
  readonly openDashboard?: (signal: AbortSignal) => Promise<void>;
  readonly openPracticeSetup?: (signal: AbortSignal) => Promise<void>;
  /** Opens https://cosmaneura.com/privacy in SFSafariViewController (same path as #593). */
  readonly openPrivacyPolicy?: (signal: AbortSignal) => Promise<void>;
  readonly activateScribe?: (signal: AbortSignal, revision: string) => Promise<void>;
  /** Trusted host supports volatile, same-account native cessation recovery. */
  readonly supportsRecorderStopReauthentication?: true;
  /** Main may own a preparation before the renderer obtains its recorder. */
  readonly supportsWorkspaceCloseReauthentication?: true;
  /** PHI-free native link request; only existing recording navigation is allowed. */
  readonly recordingOpen?: (listener: () => void) => Promise<PluginListenerHandle>;
  /** Cosmas DELETE /v1/me/account client; shows Delete account when present. */
  readonly accountSelfDelete?: AccountSelfDeleteClient;
  /** Optional SecureQueue.clearAll / desktop SQLite wipe after account delete.
   * Receives the account id bound when the server confirmed deletion, if the host exposes one. */
  readonly purgeLocalClinicalData?: (accountId?: string) => Promise<void>;
  /** Signed-in clinical account id; required for hosts that keep visit-flow IndexedDB databases. */
  readonly clinicalAccountId?: () => Promise<string>;
  /** Returns the current authorized provider workflow, never credentials. */
  connect(signal: AbortSignal): Promise<{ readonly workspace: ProviderWorkspaceHost; dispose(): Promise<void> }>;
}
interface Scope {
  readonly abort: AbortController;
  readonly revision: string;
  connecting: Promise<void>;
  connection?: Awaited<ReturnType<ProviderApplicationHost["connect"]>>;
  unmount?: () => Promise<void>;
  close?: Promise<void>;
}

const sessionReadTimeoutMs = 4_000;
const sessionReadRetries = 2;
const sessionReadBackoffMs = [250, 500] as const;
const busyEscapeAfterMs = 20_000;

/** Non-secret package stamp from assemble-time meta tags / display name. */
export function readProviderBuildDiagnostics(doc?: ParentNode | Document | null): {
  readonly build: string; readonly marker: string; readonly displayName: string;
} {
  const source = doc ?? (globalThis as { document?: Document }).document ?? null;
  const attr = (name: string): string =>
    source && "querySelector" in source
      ? source.querySelector(`meta[name="${name}"]`)?.getAttribute("content")?.trim() ?? ""
      : "";
  const build = attr("scribe-build-number");
  const marker = attr("scribe-environment-marker");
  const display = attr("scribe-bundle-display-name")
    || (source && "title" in source && typeof source.title === "string" ? source.title : "")
    || "";
  const fromDisplay = /\b([SP])\b/u.exec(display)?.[1];
  return {
    build: /^\d{1,10}$/u.test(build) ? build : "—",
    marker: marker === "S" || marker === "P" ? marker
      : fromDisplay === "S" || fromDisplay === "P" ? fromDisplay : "—",
    displayName: display || "Scribe",
  };
}

/** Accept only the account's own non-secret email for hand-off screens. */
export function providerSessionEmail(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const email = value.trim();
  if (email.length < 3 || email.length > 320 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email)) return undefined;
  return email;
}

/** Own the standalone app's visible session and complete provider workspace.
 * Authentication policy remains in the native session owner. UI access closes
 * immediately on logout/revision change, while recorder ownership survives an
 * unconfirmed stop so it can be retried instead of opening a second recorder.
 */
export function mountProviderApplication(root: HTMLElement, host: ProviderApplicationHost): () => Promise<void> {
  const supportsStopReauthentication = host.supportsRecorderStopReauthentication === true;
  let state: ProviderSessionState | null = null, observations = 0;
  let scope: Scope | undefined, listener: PluginListenerHandle | undefined;
  let recordingListener: PluginListenerHandle | undefined, recordingOpenPending = false;
  let disposed = false, busy = false, stopUnconfirmed = false, accessClosed = false, logoutPending = false;
  let accountDeleteInFlight = false;
  let operations = 0, signingOut = false;
  /** Bumped on cancel-busy so a late finally cannot unlock the next action. */
  let operationEpoch = 0;
  let closeDeletionDialog: (() => void) | undefined;
  let accountNotice: "deleted" | "session_expired" | "gone" | null = null;
  let recorderStopUnconfirmed = false;
  let cancelDialog: (() => void) | undefined;
  let cancellationReceipt: CancellationReceipt | null = null, cancellationCheckedRevision: string | null = null;
  let cancellationCheck: AbortController | undefined;
  let notice = "", polling: Promise<void> | undefined, disposal: Promise<void> | undefined;
  let checkingSession = false;
  let busyEscape = false, busyEscapeTimer: ReturnType<typeof setTimeout> | undefined;
  let setup: ProviderSetup | undefined, setupAbort: AbortController | undefined;
  let activationAttemptedRevision: string | null = null, practiceHandoffRevision: string | null = null;
  let practiceReturned = false;
  let reasonCode = "";
  let signInAgain = false;
  root.classList.add("provider-application");
  root.innerHTML = `<header class="provider-session-header"><div class="provider-brand"><span class="provider-brand-icon" aria-hidden="true">${scribeIcon}</span><strong>Scribe</strong></div><div data-session-actions></div></header>
    <section class="provider-session-status" aria-live="polite"><h1 data-session-title></h1><p data-session-message></p>
    <div data-session-recovery></div><p data-session-diagnostics hidden></p></section><main data-provider-workflow></main>`;
  const actions = root.querySelector<HTMLElement>("[data-session-actions]")!;
  const title = root.querySelector<HTMLElement>("[data-session-title]")!;
  const message = root.querySelector<HTMLElement>("[data-session-message]")!;
  const recovery = root.querySelector<HTMLElement>("[data-session-recovery]")!;
  const diagnostics = root.querySelector<HTMLElement>("[data-session-diagnostics]");
  const workflow = root.querySelector<HTMLElement>("[data-provider-workflow]")!;
  const header = root.querySelector<HTMLElement>(".provider-session-header")!;
  const positionAccount = (): void => {
    root.style.setProperty("--provider-session-header-bottom", `${Math.max(0, header.getBoundingClientRect().bottom)}px`);
  };
  const headerObserver = new ResizeObserver(positionAccount);
  headerObserver.observe(header);
  const flushRecordingOpen = (): void => {
    if (!recordingOpenPending || disposed || accessClosed || stopUnconfirmed
      || state?.phase !== "ready" || !scope?.unmount || scope.abort.signal.aborted) return;
    recordingOpenPending = false;
    workflow.dispatchEvent(new Event("scribe-open-recording"));
  };
  const requestRecordingOpen = (): void => { recordingOpenPending = true; flushRecordingOpen(); };
  const controlsLocked = (): boolean => (busy && !busyEscape) || signingOut;
  const button = (action: string, label: string): string => {
    const lockSignOut = action === "sign-out" || action === "start-over" ? signingOut
      : action === "cancel-busy" || action === "stay-signed-in" ? false
      : controlsLocked();
    return `<button data-session-action="${action}"${lockSignOut ? " disabled" : ""}>${label}</button>`;
  };
  const helpFooter = (): string => providerSupportHelpLink();
  const preClerkNotice = (code: string): string => {
    if (code === "signin_keychain_write") {
      return "Sign-in couldn't secure this device. Sign in again, or reinstall if it keeps failing.";
    }
    if (code === "signin_config_invalid") {
      return "Sign-in isn't configured on this build. Get help with the code below.";
    }
    if (code === "signin_browser_unopened") {
      return "The sign-in window didn't open. Sign in again.";
    }
    if (code === "signin_pre_callback_timeout") {
      return "Sign-in didn't finish before the secure window closed. Sign in again.";
    }
    return "Sign-in didn't finish. You can sign in again.";
  };
  const isPreClerkReason = (code: string): boolean =>
    code === "signin_keychain_write" || code === "signin_config_invalid"
    || code === "signin_browser_unopened" || code === "signin_pre_callback_timeout"
    || code === "signin_unfinished";
  const showDiagnostics = (code?: string): void => {
    if (!diagnostics) return;
    const { build, marker } = readProviderBuildDiagnostics();
    diagnostics.hidden = false;
    diagnostics.textContent = code
      ? `${providerBuildLine(build, marker)} · ${code}`
      : providerBuildLine(build, marker);
  };
  const hideDiagnostics = (): void => {
    if (!diagnostics) return;
    diagnostics.hidden = true; diagnostics.textContent = "";
  };
  const clearBusyEscape = (): void => {
    busyEscape = false;
    if (busyEscapeTimer !== undefined) { clearTimeout(busyEscapeTimer); busyEscapeTimer = undefined; }
  };
  const armBusyEscape = (): void => {
    clearBusyEscape();
    busyEscapeTimer = setTimeout(() => {
      if (disposed || !busy) return;
      busyEscape = true;
      render();
    }, busyEscapeAfterMs);
  };
  const signedInAsLine = (): string => {
    const email = providerSessionEmail(state?.providerEmail);
    return email ? `Signed in as ${email}.` : state?.providerDisplayName
      ? `Signed in as ${state.providerDisplayName}.` : "Signed in.";
  };
  const escapeHtml = (value: string): string => value
    .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&#39;");
  const render = (): void => {
    if (disposed) return;
    const phase = state?.phase ?? (notice ? "unavailable" : "loading");
    const shown: Record<ProviderSessionPhase, [string, string]> = {
      disabled: ["Setup required", "This installation is not ready for sign-in. Get help if you need assistance."],
      loading: ["Opening Scribe", "Checking your secure session…"],
      signedOut: ["Be present. Leave with your note.", "Scribe records with consent and helps you prepare a visit note for review in the CosmaNeura dashboard."],
      signingIn: ["Complete sign-in", "Finish signing in using the secure sign-in window."],
      ready: [scope?.unmount && !scope.abort.signal.aborted ? "" : "Your workspace", ""],
      signOutPending: ["Sign-out needs attention", "Check your connection. Start over clears this device. Saved recordings are kept."],
      unavailable: ["Session unavailable", "Scribe could not open your session. Try again, or quit and reopen Scribe. Your recording so far is saved."],
    };
    [title.textContent, message.textContent] = shown[phase];
    if (notice) {
      if (state === null) title.textContent = "Session unavailable";
      if (isPreClerkReason(reasonCode) && (phase === "signedOut" || phase === "unavailable")) {
        title.textContent = "Sign-in didn't finish";
      }
      message.textContent = notice;
    } else if (accountNotice && phase === "signedOut") {
      title.textContent = accountNotice === "deleted" ? "Account deleted"
        : accountNotice === "session_expired" ? "Session expired" : "Access ended";
      message.textContent = accountNotice === "deleted"
        ? "Your Cosmaneura account has been deleted. You are signed out."
        : accountNotice === "session_expired"
          ? "Your session has expired. You are signed out."
          : "This account no longer has access. You are signed out.";
    }
    actions.innerHTML = phase === "ready" ? `<details class="provider-account-menu"><summary>Account</summary><div class="provider-account-panel" role="group" aria-label="Account options">${button("sign-out", "Sign out")}${host.accountSelfDelete ? button("delete-account", "Delete account") : ""}<p data-provider-name></p>${host.cancellation ? button("cancel-scribe", cancellationReceipt ? "Cancellation status" : "Cancel Scribe access") : ""}${host.openPrivacyPolicy ? button("privacy-policy", "Privacy Policy") : ""}${helpFooter()}</div></details>`
      : phase === "signingIn" ? button("sign-out", "Sign out") : "";
    const providerName = actions.querySelector<HTMLElement>("[data-provider-name]"); if (providerName) providerName.textContent = state?.providerDisplayName ?? "Your account";
    recovery.innerHTML = "";
    if (stopUnconfirmed) {
      title.textContent = recorderStopUnconfirmed ? "Recording stop needs attention" : "Workspace close needs attention";
      message.textContent = recorderStopUnconfirmed
        ? "Recording stop could not be confirmed. Retry stopping it before reopening your workspace. Your saved work is retained."
        : "Your workspace could not finish closing. Retry closing it before continuing. Your saved work is retained.";
      recovery.innerHTML = button("stop", recorderStopUnconfirmed ? "Retry stopping recorder" : "Retry closing workspace");
      if ((supportsStopReauthentication && recorderStopUnconfirmed || host.supportsWorkspaceCloseReauthentication === true)
        && (phase === "signedOut" || phase === "unavailable")) {
        message.textContent += " Sign in with the same account to finish closing your workspace.";
        recovery.innerHTML += button("sign-in-stop", recorderStopUnconfirmed ? "Sign in to finish stopping" : "Sign in to finish closing");
      }
    } else if (phase === "ready" && cancellationReceipt) {
      title.textContent = "Scribe access is read-only";
      message.textContent = cancellationReceipt.phase === "read-only-export"
        ? `You can no longer start visits or create new notes in Scribe. Your read-only/export window ends ${new Date(cancellationReceipt.export_until).toLocaleDateString()}. Your Cosmaneura sign-in stays active.`
        : "Your export window has ended. Starting visits and creating new notes remain disabled. Record destruction and its certificate have not been completed.";
      recovery.innerHTML = (cancellationReceipt.phase === "read-only-export" && host.openDashboard ? button("dashboard", "Open dashboard to read or export") : "")
        + button("check-cancellation", "Refresh access status");
    } else if ((logoutPending || phase === "signOutPending") && !isPreClerkReason(reasonCode)) {
      title.textContent = "Sign-out needs attention";
      message.textContent = notice
        || "Check your connection. Start over clears this device. Saved recordings are kept.";
      recovery.innerHTML = button("start-over", "Start over") + button("stay-signed-in", "Stay signed in") + helpFooter();
    } else if (phase === "ready" && setup) {
      title.textContent = setup === "practice" ? "Complete practice setup" : "Finish Scribe activation";
      if (!notice) message.textContent = `${signedInAsLine()} ${setup === "practice"
        ? "Practice membership is still missing. Join or create your practice, then choose Check access. Recording stays closed until access is confirmed."
        : "Scribe activation is still missing. Complete activation, then choose Check access. Recording stays closed until access is confirmed."}`;
      recovery.innerHTML = `<p data-session-account>${escapeHtml(signedInAsLine())}</p>`
        + button("sign-out", "Use a different account")
        + (setup === "practice"
          ? (host.openPracticeSetup ? button("practice-setup", "Complete practice setup") : "") + button("open", "Check access")
          : (host.activateScribe ? button("activate", "Retry activation") : button("open", "Check access")))
        + helpFooter();
    } else if (phase === "signedOut") {
      recovery.innerHTML = button("sign-in", signInAgain || reasonCode === "signin_unfinished" ? "Sign in again" : "Sign in") + helpFooter();
    } else if (phase === "unavailable" && state?.phase === "unavailable") {
      recovery.innerHTML = button("check", "Try again") + button("sign-in", "Sign in") + button("sign-out", "Sign out") + helpFooter();
    } else if (phase === "unavailable") recovery.innerHTML = button("check", "Try again") + helpFooter();
    else if (phase === "disabled") recovery.innerHTML = button("check", "Try again") + helpFooter();
    else if (phase === "ready" && (!scope || scope.abort.signal.aborted)) {
      if (host.cancellation && cancellationCheckedRevision !== state?.revision) {
        title.textContent = "Check Scribe access";
        if (!notice) message.textContent = `${signedInAsLine()} Checking whether recording or read-only access is available for your account.`;
        recovery.innerHTML = `<p data-session-account>${escapeHtml(signedInAsLine())}</p>`
          + button("sign-out", "Use a different account") + button("open", "Check access") + helpFooter();
      } else recovery.innerHTML = button("open", "Open workspace");
    }
    if (checkingSession && !logoutPending && !stopUnconfirmed
      && (phase === "unavailable" || phase === "disabled" || phase === "loading")) {
      message.textContent = "Checking your secure session…";
    }
    if (busy && busyEscape && !logoutPending && !stopUnconfirmed) {
      recovery.innerHTML += button("cancel-busy", "Cancel");
    }
    if (reasonCode && (notice || logoutPending || phase === "signOutPending" || phase === "unavailable"
      || phase === "disabled" || (phase === "signedOut" && signInAgain) || (phase === "ready" && !!setup))) {
      showDiagnostics(reasonCode);
    } else if (phase === "disabled" || phase === "unavailable" || phase === "signedOut"
      || ((logoutPending || phase === "signOutPending") && !isPreClerkReason(reasonCode))
      || (phase === "ready" && !!setup)) {
      showDiagnostics();
    } else hideDiagnostics();
    root.setAttribute("aria-busy", String(busy && !busyEscape));
  };
  const invalidate = (): void => {
    scope?.abort.abort();
    workflow.replaceChildren(); // Clear clinical content before awaiting native I/O.
  };
  const close = async (): Promise<void> => {
    const owned = scope;
    if (!owned) return;
    invalidate();
    const closing = owned.close ??= (async () => {
      await owned.connecting; // A late connection still belongs to this scope.
      try { await owned.unmount?.(); recorderStopUnconfirmed = false; }
      catch { recorderStopUnconfirmed = true; throw new Error("provider_recorder_stop_unconfirmed"); }
      await owned.connection?.dispose();
      if (scope === owned) scope = undefined;
      stopUnconfirmed = false;
    })();
    try { await closing; }
    catch { delete owned.close; stopUnconfirmed = true; throw new Error("provider_close_unconfirmed"); }
  };
  const closeInBackground = (): void => {
    void close().catch(() => undefined).finally(render);
  };
  const accept = (value: ProviderSessionState): void => {
    if (disposed) return;
    observations += 1;
    const valid = value && ["disabled", "loading", "signedOut", "signingIn", "ready", "signOutPending", "unavailable"].includes(value.phase)
      && isUuid(value.revision);
    if (!valid) {
      if (!logoutPending && !accountDeleteInFlight) { closeDeletionDialog?.(); closeDeletionDialog = undefined; }
      setupAbort?.abort(); setup = undefined; practiceHandoffRevision = null;
      state = null; accessClosed = true; notice = "Your secure session could not be verified.";
      invalidate(); closeInBackground(); render(); return;
    }
    const changed = state?.revision !== value.revision || state.phase !== value.phase;
    // Native polling still observes revocation, but an identical observation
    // must not replace focused controls or retry a previously failed close.
    if (!changed) return;
    if (!logoutPending && !accountDeleteInFlight) { closeDeletionDialog?.(); closeDeletionDialog = undefined; }
    setupAbort?.abort(); setupAbort = undefined; setup = undefined;
    activationAttemptedRevision = null; practiceHandoffRevision = null; practiceReturned = false;
    cancelDialog?.(); cancelDialog = undefined;
    cancellationCheck?.abort(); cancellationCheck = undefined;
    cancellationCheckedRevision = null; cancellationReceipt = null;
    const nativeReason = typeof value.reasonCode === "string"
      && /^signin_[a-z0-9_]{1,40}$/u.test(value.reasonCode) ? value.reasonCode : "";
    const email = providerSessionEmail(value.providerEmail);
    state = { phase: value.phase, revision: value.revision,
      ...(typeof value.providerDisplayName === "string" && value.providerDisplayName.length <= 200 ? { providerDisplayName: value.providerDisplayName } : {}),
      ...(email ? { providerEmail: email } : {}),
      ...(nativeReason ? { reasonCode: nativeReason } : {}) };
    if (value.phase === "signedOut" && !accountDeleteInFlight) logoutPending = false;
    if (value.phase === "signOutPending" && !isPreClerkReason(nativeReason || reasonCode)) logoutPending = true;
    if (value.phase !== "signedOut") accountNotice = null;
    if (value.phase === "ready" || value.phase === "signingIn") {
      signInAgain = false;
      if (value.phase === "ready") reasonCode = "";
    } else if (nativeReason) {
      reasonCode = nativeReason;
      if (isPreClerkReason(nativeReason)) {
        signInAgain = true;
        logoutPending = false;
        notice = preClerkNotice(nativeReason);
      }
    }
    if (scope && (value.phase !== "ready" || value.revision !== scope.revision)) {
      accessClosed = true; invalidate(); closeInBackground();
    }
    notice = accessClosed && value.phase === "ready"
      ? "Your session changed and the workspace was closed. Open workspace to check access again. Recording will not restart automatically."
      : notice && (isPreClerkReason(reasonCode) || reasonCode === "signout_unconfirmed"
        || reasonCode === "start_over_failed" || reasonCode === "start_over")
        ? notice
        : "";
    render();
  };
  const readOnce = async (): Promise<{ value?: ProviderSessionState; timedOut: boolean; failed: boolean }> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    try {
      const value = await Promise.race([
        Promise.resolve().then(() => host.session.getState()),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            reject(new Error("provider_session_read_timeout"));
          }, sessionReadTimeoutMs);
        }),
      ]);
      return { value, timedOut: false, failed: false };
    } catch {
      return { timedOut, failed: true };
    } finally { clearTimeout(timer); }
  };
  const read = (): Promise<void> => {
    if (disposed) return Promise.resolve();
    return polling ??= (async () => {
      const before = observations;
      let timedOut = false;
      let failed = false;
      try {
        for (let attempt = 0; attempt <= sessionReadRetries; attempt++) {
          if (disposed || before !== observations) return;
          const result = await readOnce();
          if (!disposed && before === observations && result.value) {
            accept(result.value);
            return;
          }
          timedOut = result.timedOut;
          failed = result.failed;
          if (!failed || attempt === sessionReadRetries || disposed || before !== observations) break;
          await new Promise<void>(resolve => {
            setTimeout(resolve, sessionReadBackoffMs[Math.min(attempt, sessionReadBackoffMs.length - 1)]);
          });
        }
        if (!disposed && before === observations && failed) {
          if (!accountDeleteInFlight) { closeDeletionDialog?.(); closeDeletionDialog = undefined; }
          setupAbort?.abort(); setup = undefined; practiceHandoffRevision = null;
          if (state?.phase !== "unavailable") state = null;
          accessClosed = true; invalidate(); closeInBackground();
          notice = timedOut
            ? "The session check timed out. Try again or reopen Scribe. Your recording so far is saved."
            : "Your secure session could not be checked. Your workspace is closed. Your recording so far is saved.";
          render();
        }
      } finally { polling = undefined; }
    })();
  };
  const checkCancellation = async (): Promise<boolean> => {
    if (!host.cancellation) return true;
    const expected = state;
    if (expected?.phase !== "ready") return false;
    cancellationCheck?.abort();
    const abort = new AbortController(); cancellationCheck = abort;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const receipt = await Promise.race([host.cancellation.status(abort.signal), new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => { abort.abort(); reject(new Error("scribe_cancellation_status_timeout")); }, 5000);
      })]);
      if (disposed || abort.signal.aborted || state?.phase !== "ready" || state.revision !== expected.revision) return false;
      if (cancellationReceipt && receipt === null) throw new Error("scribe_cancellation_receipt_unconfirmed");
      cancellationReceipt = receipt; cancellationCheckedRevision = expected.revision;
      if (receipt) { accessClosed = true; recordingOpenPending = false; await close(); render(); return false; }
      return true;
    } catch {
      if (!disposed && state?.phase === "ready" && state.revision === expected.revision) {
        accessClosed = true; cancellationCheckedRevision = null;
        notice = "Scribe access could not be checked. Recording stays closed. Retry the access check or sign out."; render();
      }
      return false;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      abort.abort(); if (cancellationCheck === abort) cancellationCheck = undefined;
    }
  };
  const open = async (): Promise<void> => {
    await close();
    await read();
    if (disposed || !listener || logoutPending || state?.phase !== "ready") return;
    notice = "Checking Scribe access…"; render();
    if (!await checkCancellation()) return;
    if (disposed || logoutPending || state?.phase !== "ready") return;
    setup = undefined;
    const owned: Scope = { abort: new AbortController(), revision: state.revision, connecting: Promise.resolve() };
    scope = owned; accessClosed = false;
    notice = "Connecting your workspace…"; render();
    owned.connecting = Promise.resolve().then(async () => {
      try {
        const connection = await host.connect(owned.abort.signal);
        owned.connection = connection;
        if (disposed || owned.abort.signal.aborted || state?.phase !== "ready" || state.revision !== owned.revision) return;
        if (connection.workspace.signal.aborted) throw new Error("provider_connection_closed");
        connection.workspace.signal.addEventListener("abort", () => {
          if (scope !== owned || owned.abort.signal.aborted) return;
          accessClosed = true; notice = "Your workspace connection closed. Check your session and reopen to continue.";
          invalidate(); closeInBackground(); render();
        }, { once: true });
        owned.unmount = mountProviderWorkspace(workflow, connection.workspace);
        notice = "";
      } catch (error) {
        if (disposed || owned.abort.signal.aborted || state?.phase !== "ready" || state.revision !== owned.revision) return;
        owned.abort.abort(); accessClosed = true;
        if (error instanceof ProviderSetupRequired) {
          setup = error.setup; notice = ""; recordingOpenPending = false;
        } else notice = "Your workspace could not be opened. Check your connection and try again.";
      }
    });
    await owned.connecting;
    if (owned.abort.signal.aborted) await close();
    if (!disposed && !logoutPending && sessionState()?.phase === "ready" && sessionState()?.revision === owned.revision
      && setup === "activation" && host.activateScribe && activationAttemptedRevision !== owned.revision) {
      activationAttemptedRevision = owned.revision;
      const abort = new AbortController(); setupAbort?.abort(); setupAbort = abort;
      notice = "Activating Scribe… Recording stays closed while access is checked."; render();
      try {
        await host.activateScribe(abort.signal, owned.revision);
        await read();
        if (disposed || abort.signal.aborted || logoutPending || sessionState()?.phase !== "ready"
          || sessionState()?.revision !== owned.revision) return;
        setup = undefined;
        await open(); // A fresh authorized connection is required after the write.
      } catch (error) {
        if (!disposed && !abort.signal.aborted && sessionState()?.phase === "ready" && sessionState()?.revision === owned.revision) {
          if (error instanceof ProviderSetupRequired && error.setup === "practice") { setup = "practice"; notice = ""; }
          else notice = "Scribe activation could not be confirmed. Recording stays closed. Retry activation or sign out.";
        }
      } finally { abort.abort(); if (setupAbort === abort) setupAbort = undefined; }
    }
    render();
    flushRecordingOpen();
  };
  const perform = async (action: string): Promise<void> => {
    if (disposed) return;
    if (action === "cancel-busy") {
      if (!busyEscape) return;
      clearBusyEscape();
      operationEpoch += 1;
      operations = 0; busy = false; checkingSession = false; signingOut = false;
      notice = "That request was canceled. Your saved recordings are kept.";
      render();
      return;
    }
    if (action === "sign-out" || action === "start-over" ? signingOut : (busy && !busyEscape)) return;
    // Only Cancel bumps the epoch; overlapping uncancelled actions share it and both decrement.
    const mine = operationEpoch;
    operations += 1; busy = true; armBusyEscape();
    if (action === "sign-out" || action === "start-over") signingOut = true;
    if (action === "check") checkingSession = true;
    notice = "";
    if (action === "sign-in") { signInAgain = false; reasonCode = ""; }
    else if (action !== "start-over" && action !== "stay-signed-in") reasonCode = "";
    render();
    try {
      if (action === "stay-signed-in") {
        // Keep #587's signOutPending fence: never re-sign a different or old user.
        // Only reopen when the same local session is still ready.
        logoutPending = false;
        await read();
        const current = sessionState();
        if (current?.phase === "ready") {
          notice = ""; reasonCode = "";
          await open();
        } else if (current?.phase === "signOutPending") {
          logoutPending = true;
          notice = "Check your connection. Sign-out is still unfinished. Saved recordings are kept. Start over clears this device.";
          reasonCode = "signout_unconfirmed";
        } else {
          notice = "This session is no longer available locally. Start over or sign in again. Saved recordings are kept.";
        }
      } else if (action === "sign-out") {
        setupAbort?.abort(); practiceHandoffRevision = null;
        logoutPending = true;
        accessClosed = true; invalidate();
        // Persist native logout intent even if the recorder's stop fails. A
        // failed cleanup must never leave the native session silently signed in.
        const before = observations;
        const signingOut = host.session.signOut();
        const closing = close();
        const results = await Promise.allSettled([signingOut, closing]);
        if (results[0].status === "fulfilled") {
          if (before === observations) accept(results[0].value);
        } else {
          notice = "Check your connection. Sign-out could not finish. Saved recordings are kept. Start over clears this device, or stay signed in if this session is still valid locally.";
        }
        if (results[1].status === "rejected") stopUnconfirmed = true;
        await read();
        if (notice) reasonCode = "signout_unconfirmed";
      } else if (action === "start-over") {
        setupAbort?.abort(); practiceHandoffRevision = null;
        logoutPending = true;
        accessClosed = true; invalidate();
        const before = observations;
        try {
          await close().catch(() => undefined);
          const value = await host.session.signOut();
          if (before === observations) accept(value);
          await read();
          if (sessionState()?.phase === "signedOut") {
            logoutPending = false; signInAgain = true; reasonCode = "start_over";
            notice = "This device was cleared. Sign in again when you are ready.";
          } else {
            reasonCode = "start_over_failed";
            notice = notice || "Start over could not finish. Your workspace stays closed.";
          }
        } catch {
          reasonCode = "start_over_failed";
          notice = "Start over could not finish. Your workspace stays closed.";
          await read();
        }
      } else if (action === "stop") {
        await close();
      } else if (action === "sign-in-stop") {
        if (!(supportsStopReauthentication && recorderStopUnconfirmed || host.supportsWorkspaceCloseReauthentication === true) || !stopUnconfirmed
          || (state?.phase !== "signedOut" && state?.phase !== "unavailable")) return;
        // Keep the old workspace and recorder fenced. Authentication can recover
        // its native cessation request; no new recorder/workspace opens here.
        accessClosed = true; invalidate();
        const before = observations;
        const value = await host.session.signIn();
        if (before === observations) accept(value);
        await read();
        if (sessionState()?.phase === "ready") await close();
      } else if (action === "sign-in") {
        await close();
        if (mine !== operationEpoch) return;
        const before = observations;
        try {
          const value = await host.session.signIn();
          if (mine !== operationEpoch) return;
          if (before === observations) accept(value);
          await read();
          if (mine !== operationEpoch) return;
          if (state?.phase === "ready") {
            signInAgain = false; reasonCode = ""; notice = "";
            await open();
          }
        } catch {
          if (mine !== operationEpoch) return;
          signInAgain = true;
          await read();
          if (mine !== operationEpoch) return;
          const nativeReason = sessionState()?.reasonCode;
          reasonCode = nativeReason && isPreClerkReason(nativeReason) ? nativeReason : "signin_unfinished";
          notice = preClerkNotice(reasonCode);
          // Pre-Clerk faults must never strand on Retry sign out only.
          if (isPreClerkReason(reasonCode)) logoutPending = false;
          else if (sessionState()?.phase === "signOutPending") logoutPending = true;
        }
      } else if (action === "cancel-scribe") {
        if (state?.phase !== "ready" || !host.cancellation) return;
        cancelDialog?.();
        cancelDialog = openCancellationDialog(root, host.cancellation, close, receipt => {
          accessClosed = true; cancellationReceipt = receipt; cancellationCheckedRevision = state?.revision ?? null;
          recordingOpenPending = false;
          notice = receipt.phase === "read-only-export"
            ? "Scribe cancellation is recorded. You can no longer start visits or create new notes. Existing records remain available during your read-only/export window."
            : "Your export window has ended. Starting visits and creating new notes remain disabled. Record destruction has not been completed.";
          render();
        }, host.openDashboard);
      } else if (action === "dashboard") {
        if (state?.phase !== "ready" || cancellationReceipt?.phase !== "read-only-export" || !host.openDashboard) return;
        await host.openDashboard(new AbortController().signal);
      } else if (action === "privacy-policy") {
        if (state?.phase !== "ready" || !host.openPrivacyPolicy) return;
        const menu = actions.querySelector<HTMLDetailsElement>(".provider-account-menu");
        if (menu) menu.open = false;
        await host.openPrivacyPolicy(new AbortController().signal);
      } else if (action === "practice-setup") {
        if (state?.phase !== "ready" || setup !== "practice" || !host.openPracticeSetup || cancellationReceipt || stopUnconfirmed) return;
        const revision = state.revision, abort = new AbortController(); setupAbort = abort;
        practiceHandoffRevision = revision; practiceReturned = false;
        try { await host.openPracticeSetup(abort.signal); }
        catch (error) { if (practiceHandoffRevision === revision) practiceHandoffRevision = null; throw error; }
        finally { if (setupAbort === abort) setupAbort = undefined; }
      } else if (action === "activate") {
        if (setup !== "activation" || cancellationReceipt || stopUnconfirmed) return;
        activationAttemptedRevision = null; await open();
      } else if (action === "check-cancellation") { await checkCancellation(); }
      else if (action === "open") await open();
      else if (action === "check") {
        await read();
        if (!notice && sessionState()?.phase === "unavailable") {
          notice = "Your session is still unavailable. Sign in to start a new session.";
        }
      }
    } catch {
      if (!stopUnconfirmed && reasonCode !== "signin_unfinished" && reasonCode !== "start_over_failed") {
        notice = "This action could not be confirmed. Check your session and try again.";
        reasonCode = reasonCode || "action_unconfirmed";
      }
    } finally {
      if (mine === operationEpoch) {
        operations = Math.max(0, operations - 1);
        busy = operations > 0;
        if (!busy) clearBusyEscape();
      }
      if (action === "sign-out" || action === "start-over") signingOut = false;
      if (action === "check") checkingSession = false;
      render();
      recheckPractice();
    }
  };
  const clicked = (event: Event): void => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const action = target.closest<HTMLButtonElement>("button[data-session-action]")?.dataset.sessionAction;
    if (action === "delete-account") {
      if (disposed || (busy && !busyEscape) || stopUnconfirmed || logoutPending || state?.phase !== "ready" || !host.accountSelfDelete) return;
      const live = workflow.dataset.providerRecordingActive === "true"
        && workflow.dataset.providerUploadPending !== "true";
      const menu = actions.querySelector<HTMLDetailsElement>(".provider-account-menu");
      if (menu) menu.open = false;
      if (live) { notice = ACCOUNT_SELF_DELETE_MESSAGES.recordingActive; render(); return; }
      const revision = state.revision, client = host.accountSelfDelete;
      notice = ""; closeDeletionDialog?.();
      let pendingNotice: "deleted" | "session_expired" | "gone" = "deleted";
      // Bound once when the server confirms deletion; null means it could not be bound.
      let deletedAccountId: string | null | undefined;
      const bindDeletedAccount = async (): Promise<void> => {
        if (!host.clinicalAccountId) return;
        deletedAccountId = null;
        try {
          const id = await host.clinicalAccountId();
          if (isUuid(id)) deletedAccountId = id.toLowerCase();
        } catch { /* purge refuses without a bound account */ }
      };
      const recordingActive = (): boolean => workflow.dataset.providerRecordingActive === "true"
        && workflow.dataset.providerUploadPending !== "true";
      closeDeletionDialog = mountAccountSelfDeleteDialog(document.body, {
        client: {
          deleteAccount: async (request, signal) => {
            if (recordingActive()) return { outcome: "recording_active" as const };
            accountDeleteInFlight = true;
            try {
              const result = await client.deleteAccount(request, signal);
              if (result.outcome === "deleted") { pendingNotice = "deleted"; await bindDeletedAccount(); }
              else if (result.outcome === "unauthorized") pendingNotice = "session_expired";
              else if (result.outcome === "gone") pendingNotice = "gone";
              else accountDeleteInFlight = false;
              return result;
            } catch (error) { accountDeleteInFlight = false; throw error; }
          },
        },
        sameAccountSession: () =>
          accountDeleteInFlight || (state?.phase === "ready" && state.revision === revision),
        closeWorkspace: close,
        purgeLocalClinicalData: async () => {
          if (!host.clinicalAccountId) {
            await host.purgeLocalClinicalData?.();
            return;
          }
          const accountId = deletedAccountId;
          if (!accountId) throw new Error("clinical_account_unavailable");
          await purgeLocalClinicalWithFlowDatabases(
            async () => { await host.purgeLocalClinicalData?.(accountId); }, undefined, accountId,
          );
        },
        clearLocalCredentials: async () => {
          clearCachedProviderPreferences();
          logoutPending = true; accessClosed = true; invalidate();
          await close().catch(() => undefined);
          const before = observations;
          try {
            const signedOut = await host.session.signOut();
            if (before === observations) accept(signedOut);
          } catch {
            accountDeleteInFlight = false; render();
            throw new Error("account_self_delete_local_clear_failed");
          }
          accountNotice = pendingNotice; accountDeleteInFlight = false; logoutPending = false;
          await read(); render();
        },
      });
      return;
    }
    if (action) void perform(action);
  };
  const dismissAccount = (event: Event): void => {
    const menu = actions.querySelector<HTMLDetailsElement>(".provider-account-menu[open]");
    if (menu && event.target instanceof Node && !menu.contains(event.target)) menu.open = false;
  };
  const accountToggled = (event: Event): void => {
    if (!(event.target instanceof HTMLDetailsElement) || !event.target.matches(".provider-account-menu")) return;
    positionAccount();
    if (event.target.open) event.target.querySelector(".provider-account-panel")!.scrollTop = 0;
  };
  const accountScrolled = (): void => {
    if (actions.querySelector(".provider-account-menu[open]")) positionAccount();
  };
  const accountKey = (event: KeyboardEvent): void => {
    const menu = actions.querySelector<HTMLDetailsElement>(".provider-account-menu[open]");
    if (event.key !== "Escape" || !menu) return;
    event.preventDefault();
    menu.open = false;
    menu.querySelector("summary")?.focus();
  };
  const recheckPractice = (): void => {
    if (!disposed && !busy && !logoutPending && !stopUnconfirmed && !cancellationReceipt && setup === "practice"
      && practiceReturned && practiceHandoffRevision === sessionState()?.revision && sessionState()?.phase === "ready") {
      practiceHandoffRevision = null; practiceReturned = false; void perform("open");
    }
  };
  const resume = (): void => {
    if (document.visibilityState !== "visible") return;
    if (practiceHandoffRevision !== null) practiceReturned = true;
    void read().then(recheckPractice);
  };
  const sessionState = (): ProviderSessionState | null => state;
  root.addEventListener("click", clicked);
  root.addEventListener("toggle", accountToggled, true);
  document.addEventListener("scroll", accountScrolled, true);
  document.addEventListener("pointerdown", dismissAccount);
  document.addEventListener("focusin", dismissAccount);
  document.addEventListener("keydown", accountKey);
  document.addEventListener("visibilitychange", resume);
  const timer = setInterval(() => { void read(); }, 5000); // Native state only, never a token.
  render();
  const starting = (async () => {
    try {
      if (host.recordingOpen) {
        try {
          const added = await host.recordingOpen(requestRecordingOpen);
          if (disposed) { await added.remove(); return; }
          recordingListener = added;
        } catch { /* Navigation failure does not weaken or replace authentication. */ }
      }
      const added = await host.session.addListener("authStateChanged", accept);
      if (disposed) { await added.remove(); return; }
      listener = added;
      await read();
      // Restored sign-in opens once. A revoked or closed connection always
      // requires an explicit reopen, including a later identical ready state.
      if (!disposed && !accessClosed && sessionState()?.phase === "ready") await perform("open");
    } catch {
      notice = "The native session is unavailable. Reopen Scribe to try again.";
      accessClosed = true; render();
    }
  })();
  return (): Promise<void> => {
    if (disposal) return disposal;
    disposed = true; setupAbort?.abort(); cancellationCheck?.abort(); cancelDialog?.();
    closeDeletionDialog?.(); closeDeletionDialog = undefined; clearBusyEscape();
    invalidate(); clearInterval(timer); headerObserver.disconnect();
    root.removeEventListener("click", clicked);
    root.removeEventListener("toggle", accountToggled, true);
    document.removeEventListener("scroll", accountScrolled, true);
    document.removeEventListener("pointerdown", dismissAccount);
    document.removeEventListener("focusin", dismissAccount);
    document.removeEventListener("keydown", accountKey);
    document.removeEventListener("visibilitychange", resume);
    disposal = (async () => {
      try { await starting; await close(); await listener?.remove(); await recordingListener?.remove(); root.replaceChildren(); }
      catch { disposal = undefined; throw new Error("provider_close_unconfirmed"); }
    })();
    return disposal;
  };
}
