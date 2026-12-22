import type { NativeRecordingCommand } from "./native-recorder";
import type { MicrophoneInput } from "../native/microphone-input";
import { registerPlugin, type PluginListenerHandle } from "@capacitor/core";
import type { ProviderRuntimeProfile } from "./runtime-profile";

export type ProviderAction = "catalog" | "encounters" | "mount" | "recorder" | "recorder-context" | "capture-admissions" | "capture-operations" | "capture-notes" | "note-opening" | "cancellation" | "activation";
export type ProviderSessionPhase = "disabled" | "loading" | "signedOut" | "signingIn" | "ready" | "signOutPending" | "unavailable";
export interface ProviderSessionState {
  readonly phase: ProviderSessionPhase; readonly revision: string;
  /** Optional ready-account correlation metadata; never an authorization grant. */
  readonly accountIdentitySHA256?: string;
  readonly providerDisplayName?: string;
  /** Optional account email for hand-off screens; never an authorization grant. */
  readonly providerEmail?: string;
  /** Non-secret recovery code for auth fault screens; never a token or key. */
  readonly reasonCode?: string;
  readonly recordingSignInPreparationVersion?: 1;
  readonly recordingInitialStartVersion?: 1;
  readonly desktopSourcePreparationVersion?: 1;
}
export interface NativeProviderSession {
  getState(): Promise<ProviderSessionState>;
  signIn(): Promise<ProviderSessionState>;
  signOut(): Promise<ProviderSessionState>;
  /**
   * Cosmas self-delete (T-REL-8a / PR #940): DELETE <coreOrigin>/v1/me/account
   * with Authorization Bearer <Clerk JWT> and body { confirm: "DELETE" }.
   * Native owns the token; JavaScript never receives it.
   */
  deleteAccount?(request: { confirm: "DELETE" }): Promise<{
    readonly unauthorized?: true;
    readonly gone?: true;
    readonly unavailable?: true;
    readonly retryable?: true;
    readonly recordingActive?: true;
    readonly reauthRequired?: true;
    readonly status?: "deleted" | "already_deleted";
    readonly practiceLeftOwnerless?: boolean;
    readonly clerkIdentityRemoved?: boolean;
  }>;
  addListener(event: "authStateChanged", listener: (state: ProviderSessionState) => void): Promise<PluginListenerHandle>;
}
export interface NativeProviderState {
  readonly phase: string; readonly revision: string; readonly providerReady?: boolean; readonly nativeRecordingVersion?: number; readonly nativePassagePlaybackVersion?: number;
  readonly providerDisplayName?: string;
  readonly recordingSignInPreparationVersion?: 1;
}
export interface ProviderNativePlugin {
  recordProviderEntryTiming?(request: { revision: string; phase: "app-to-patients" | "patient-form"
    | "patient-to-consent" | "patient-to-visit-ready" | "consent-to-record-ready"; durationMs: number }): Promise<void>;
  playProviderPassage?(request: { requestId: string; revision: string; workspaceId: string; bindingRef: string; sessionId: string; segmentId: string }): Promise<unknown>;
  readProviderPassage?(request: { requestId: string; revision: string }): Promise<unknown>;
  stopProviderPassage?(request: { requestId: string }): Promise<void>;
  /** Numeric renderer duration only; never start intent, authorization or content. */
  recordProviderReadyTiming?(request: { revision: string; durationMs: number }): Promise<void>;
  /** Optional current-mount auth work only; no consent, session or source grant. */
  prepareProviderSignIn?(request: { preparationId: string; revision: string; workspaceId: string; bindingRef: string }): Promise<{ revision: string }>;
  abandonProviderSignIn?(request: { preparationId: string }): Promise<void>;
  /** Read-only metadata; never starts or admits a recording. */
  getProviderActiveRecording?(request: { revision: string }): Promise<unknown>;
  openProviderRecording?(request: { requestId: string; revision: string; workspaceId: string; bindingRef: string; sessionId: string; authorizationId?: string; initialStart?: true }): Promise<unknown>;
  providerRecordingCommand?(request: { requestId: string; revision: string; recorderId: string; kind: NativeRecordingCommand; input?: MicrophoneInput; inputId?: string }): Promise<unknown>;
  prepareProviderSource(request: { revision: string; workspaceId: string; bindingRef: string;
    sessionId: string; leaseId: string; leaseReceiptId: string; leaseGeneration: number;
    captureAuthorizedUntil: string; firstSequenceNumber?: number }): Promise<{ revision: string; sessionId: string }>;
  closeProviderSource(request: { sessionId: string }): Promise<void>;
  getProviderState(): Promise<NativeProviderState>;
  addListener(event: "authStateChanged", listener: (state: NativeProviderState) => void): Promise<PluginListenerHandle>;
  providerRequest(request: { requestId: string; revision: string; action: ProviderAction; key: string; body: string }): Promise<{
    readonly requestId: string; readonly revision: string; readonly status: number; readonly body: string;
  }>;
  cancelProviderRequest(request: { requestId: string }): Promise<void>;
}

export interface StandaloneProviderNative {
  getProviderConfiguration(): Promise<{ enabled: boolean; coreOrigin: string; uploadOrigins: string[];
    /** Returned only when the sealed native identity and receiver profiles agree. */
    profile?: ProviderRuntimeProfile }>;
  openProviderCore(request: { appointmentRef: string | null }
    | { destination: "onboarding" | "privacy" }): Promise<void>;
}

export interface IOSRecordingOpenPlugin {
  takeRecordingOpenRequest(): Promise<unknown>;
  addListener(event: "recordingOpen", listener: (value: unknown) => void): Promise<PluginListenerHandle>;
}

// Register once: startup and the encounter backend share the same native owner.
export const nativeProviderPlugin = registerPlugin<ProviderNativePlugin & NativeProviderSession & StandaloneProviderNative & IOSRecordingOpenPlugin>("CosmasWorkspaceAuth");
