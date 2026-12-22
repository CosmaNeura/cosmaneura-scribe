
export type AccountDeleteConfirm = "DELETE";
export interface AccountSelfDeleteRequest { readonly confirm: AccountDeleteConfirm; }
export type AccountSelfDeleteStatus = "deleted" | "already_deleted";
export interface AccountSelfDeleteSuccess {
  readonly outcome: "deleted"; readonly status: AccountSelfDeleteStatus;
  readonly practiceLeftOwnerless: boolean; readonly clerkIdentityRemoved: boolean;
}
export type AccountSelfDeleteResult =
  | AccountSelfDeleteSuccess
  | { readonly outcome: "unauthorized" | "gone" | "unavailable" | "retryable" | "recording_active" | "reauth_required" };
export type AccountSelfDeletePhase =
  | "confirming" | "submitting" | "failed" | "clearing" | "complete" | "local_clear_failed" | "closed";
export type AccountSelfDeleteCompletion = "deleted" | "session_expired" | "gone" | "local_clear_failed";
export interface AccountSelfDeleteState {
  readonly phase: AccountSelfDeletePhase; readonly confirmation: string; readonly error: string | null;
  readonly retryable: boolean; readonly completion: AccountSelfDeleteCompletion | null;
  readonly practiceLeftOwnerless: boolean | null;
}
export interface AccountSelfDeleteClient {
  deleteAccount(request: AccountSelfDeleteRequest, signal?: AbortSignal): Promise<AccountSelfDeleteResult>;
}
export interface AccountSelfDeleteHost {
  readonly client: AccountSelfDeleteClient;
  sameAccountSession(): boolean;
  closeWorkspace(): Promise<void>;
  purgeLocalClinicalData(): Promise<void>;
  clearLocalCredentials(): Promise<void>;
}

const CONFIRM: AccountDeleteConfirm = "DELETE";
const MESSAGES = {
  unavailable: "Account deletion isn't available yet, contact support",
  retryable: "Account deletion is temporarily unavailable. Try again.",
  keepSession: "Account deletion failed. Your account is still signed in. Try again or contact support.",
  reauthRequired: "For security, sign out, sign in again, then delete your account.",
  localClearFailed:
    "Your Cosmaneura account was deleted, but this device could not finish signing out. Tap Done, then Retry sign out.",
  sessionExpired: "Your session has expired. You are signed out.",
  gone: "This account no longer has access. You are signed out.",
  deleted: "Your account has been deleted. You are signed out.",
  recordingActive: "Stop the recording before deleting your account.",
} as const;
export const ACCOUNT_SELF_DELETE_MESSAGES = MESSAGES;

function deletedSuccess(
  row: Record<string, unknown>, statusKey: string, ownerlessKey: string, clerkKey: string, err: string,
): AccountSelfDeleteSuccess {
  const status = row[statusKey], ownerless = row[ownerlessKey], clerk = row[clerkKey];
  // H11: require the three fields; ignore extras.
  if ((status !== "deleted" && status !== "already_deleted")
    || typeof ownerless !== "boolean" || typeof clerk !== "boolean") throw new Error(err);
  return { outcome: "deleted", status, practiceLeftOwnerless: ownerless, clerkIdentityRemoved: clerk };
}

export function interpretAccountSelfDeleteResponse(status: number, body: unknown): AccountSelfDeleteResult {
  if (status === 401) return { outcome: "unauthorized" };
  if (status === 403) return { outcome: "reauth_required" };
  if (status === 410) return { outcome: "gone" };
  if (status === 404) return { outcome: "unavailable" };
  if (status === 503) return { outcome: "retryable" };
  if (status !== 200) throw new Error(`account_self_delete_http_${status}`);
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("account_self_delete_body");
  return deletedSuccess(body as Record<string, unknown>, "status", "practice_left_ownerless",
    "clerk_identity_removed", "account_self_delete_body");
}

export function interpretAccountSelfDeleteBridge(value: unknown): AccountSelfDeleteResult {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("account_self_delete_bridge");
  const row = value as Record<string, unknown>, keys = Object.keys(row);
  if (keys.length === 1) {
    for (const [k, o] of [["unauthorized", "unauthorized"], ["gone", "gone"], ["unavailable", "unavailable"],
      ["retryable", "retryable"], ["recordingActive", "recording_active"],
      ["reauthRequired", "reauth_required"]] as const) {
      if (row[k] === true) return { outcome: o };
    }
  }
  try {
    return deletedSuccess(row, "status", "practiceLeftOwnerless", "clerkIdentityRemoved",
      "account_self_delete_bridge");
  } catch { throw new Error("account_self_delete_bridge"); }
}

function completionFor(result: AccountSelfDeleteResult): AccountSelfDeleteCompletion | null {
  if (result.outcome === "deleted") return "deleted";
  if (result.outcome === "gone") return "gone";
  return null;
}
const endsSession = (result: AccountSelfDeleteResult): boolean =>
  result.outcome === "deleted" || result.outcome === "gone";
const idle = (): AccountSelfDeleteState => ({
  phase: "confirming", confirmation: "", error: null, retryable: false, completion: null, practiceLeftOwnerless: null,
});

export function accountSelfDelete(
  host: AccountSelfDeleteHost, changed: (value: AccountSelfDeleteState) => void,
): {
  read(): AccountSelfDeleteState; confirm(value: string): void; submit(): Promise<void>;
  cancel(): boolean; acknowledge(): boolean; dispose(): void;
} {
  const abort = new AbortController();
  let state: AccountSelfDeleteState = idle();
  let running = false, serverEndedSession = false;
  const publish = (next: AccountSelfDeleteState): void => {
    state = next; if (!abort.signal.aborted) changed(state);
  };
  const active = (): boolean => !abort.signal.aborted && host.sameAccountSession();
  const base = (phase: AccountSelfDeletePhase, rest: Partial<AccountSelfDeleteState> = {}): AccountSelfDeleteState => ({
    phase, confirmation: "", error: null, retryable: false, completion: null, practiceLeftOwnerless: null, ...rest,
  });
  return {
    read: () => state,
    confirm: value => {
      if (running || abort.signal.aborted) return;
      if (state.phase !== "confirming" && state.phase !== "failed") return;
      if (state.completion !== null) return;
      publish(base("confirming", { confirmation: value }));
    },
    submit: async () => {
      if (running || abort.signal.aborted || state.phase === "complete" || state.phase === "local_clear_failed") return;
      if (state.confirmation !== CONFIRM || !["confirming", "failed"].includes(state.phase)) return;
      running = true;
      publish(base("submitting", { confirmation: CONFIRM }));
      try {
        if (!active()) throw new Error("account_self_delete_session_changed");
        const result = await host.client.deleteAccount({ confirm: CONFIRM }, abort.signal);
        if (result.outcome === "unavailable") {
          publish(base("failed", { confirmation: CONFIRM, error: MESSAGES.unavailable })); return;
        }
        if (result.outcome === "retryable") {
          publish(base("failed", { confirmation: CONFIRM, error: MESSAGES.retryable, retryable: true })); return;
        }
        if (result.outcome === "recording_active") {
          publish(base("failed", { confirmation: CONFIRM, error: MESSAGES.recordingActive })); return;
        }
        // 403: sign-in older than 10 minutes — stay signed in; user must sign out and back in.
        if (result.outcome === "reauth_required") {
          publish(base("failed", { confirmation: CONFIRM, error: MESSAGES.reauthRequired })); return;
        }
        // 401 is never a delete: keepSession copy + re-auth (clear credentials), no clinical wipe.
        if (result.outcome === "unauthorized") {
          publish(base("failed", { confirmation: CONFIRM, error: MESSAGES.keepSession }));
          try { await host.clearLocalCredentials(); } catch { /* re-auth best effort */ }
          return;
        }
        if (!endsSession(result)) throw new Error("account_self_delete_unconfirmed");
        const completion = completionFor(result);
        if (completion === null) throw new Error("account_self_delete_unconfirmed");
        serverEndedSession = true;
        const ownerless = result.outcome === "deleted" ? result.practiceLeftOwnerless : false;
        publish(base("clearing", { completion, practiceLeftOwnerless: ownerless }));
        // H9: surface unconfirmed stop (do not swallow).
        await host.closeWorkspace();
        let purgeFailed = false;
        if (result.outcome === "deleted") {
          try { await host.purgeLocalClinicalData(); } catch { purgeFailed = true; }
        }
        await host.clearLocalCredentials();
        if (purgeFailed) throw new Error("clinical_purge_failed");
        publish(base("complete", { completion, practiceLeftOwnerless: ownerless }));
      } catch {
        if (serverEndedSession) {
          publish(base("local_clear_failed", {
            error: MESSAGES.localClearFailed, completion: "local_clear_failed",
            practiceLeftOwnerless: state.practiceLeftOwnerless,
          }));
        } else if (!abort.signal.aborted) {
          publish(base("failed", {
            confirmation: state.confirmation === CONFIRM ? CONFIRM : state.confirmation,
            error: MESSAGES.keepSession,
          }));
        }
      } finally { running = false; }
    },
    cancel: () => {
      if (running || serverEndedSession || state.phase === "complete" || state.phase === "local_clear_failed") return false;
      abort.abort(); state = base("closed"); return true;
    },
    acknowledge: () => {
      if (state.phase !== "complete" && state.phase !== "local_clear_failed") return false;
      abort.abort();
      state = base("closed", { completion: state.completion, practiceLeftOwnerless: state.practiceLeftOwnerless });
      return true;
    },
    dispose: () => {
      abort.abort();
      state = base("closed", { completion: state.completion, practiceLeftOwnerless: state.practiceLeftOwnerless });
    },
  };
}

export function clearCachedProviderPreferences(): void {
  try {
    const keys: string[] = [];
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (key?.startsWith("scribe-preferences-v1:")) keys.push(key);
    }
    for (const key of keys) localStorage.removeItem(key);
  } catch { /* Preferences are best-effort; Keychain/session clear is authoritative. */ }
}
