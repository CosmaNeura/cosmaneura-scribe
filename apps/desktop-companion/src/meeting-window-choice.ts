import { CAPTURE_OPERATION_TIMEOUT_MS } from "./config.js";
import type { NativeMeetingWindow } from "./native-provider-presentation.js";

/** Main-only provenance; neither native identities nor this field cross IPC.
 * Only a provider's deliberate choice selects a call. Any page can set a
 * Chrome window title, so no title is evidence of a Meet or Zoom call. */
export interface MeetingWindowChoice {
  readonly id: string;
  readonly value: NativeMeetingWindow;
  readonly selection?: "explicit";
}

export function sameCallWindow(a: NativeMeetingWindow, b: NativeMeetingWindow): boolean {
  return a.application === b.application && a.processID === b.processID
    && a.windowID === b.windowID && a.title === b.title;
}

/** Metadata only. The native implementation has the same deadline; keep it at
 * this boundary too so cancellation/late injected replies cannot restore a
 * selection or retain a provider's Start indefinitely. */
export function readMeetingWindows(list: (signal: AbortSignal) => Promise<readonly NativeMeetingWindow[]>,
  signal: AbortSignal): Promise<readonly NativeMeetingWindow[]> {
  const deadline = new AbortController(), operationSignal = AbortSignal.any([signal, deadline.signal]);
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error?: unknown, values?: readonly NativeMeetingWindow[]): void => {
      if (settled) return;
      settled = true; clearTimeout(timer); signal.removeEventListener("abort", cancelled);
      if (error !== undefined || operationSignal.aborted || values === undefined) reject(error instanceof Error ? error : unavailable());
      else resolve(values);
    };
    const cancelled = (): void => { deadline.abort(); finish(unavailable()); };
    const timer = setTimeout(cancelled, CAPTURE_OPERATION_TIMEOUT_MS);
    signal.addEventListener("abort", cancelled, { once: true });
    if (signal.aborted) { cancelled(); return; }
    void Promise.resolve().then(() => {
      if (operationSignal.aborted) throw unavailable();
      return list(operationSignal);
    }).then(values => {
      if (!Array.isArray(values)) { finish(unavailable()); return; }
      const rows = values as readonly NativeMeetingWindow[];
      if (rows.length > 64 || rows.some(value => !value
        || !["com.google.Chrome", "us.zoom.xos"].includes(value.application)
        || !Number.isSafeInteger(value.processID) || value.processID < 1
        || !Number.isSafeInteger(value.windowID) || value.windowID < 1
        || typeof value.title !== "string" || !value.title || value.title.length > 512
        || [...value.title].some(c => c.codePointAt(0)! < 32 || c.codePointAt(0) === 127))
        || new Set(rows.map(value => `${value.application}:${value.processID}:${value.windowID}`)).size !== rows.length) {
        finish(unavailable()); return;
      }
      finish(undefined, rows.map(value => Object.freeze({ ...value })));
    }, error => finish(error));
  });
}
function unavailable(): Error { return new Error("Call window selection is unavailable."); }
