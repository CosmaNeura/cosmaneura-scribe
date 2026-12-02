import { expect, it, vi } from "vitest";
import { CAPTURE_OPERATION_TIMEOUT_MS } from "./config.js";
import { readMeetingWindows, sameCallWindow } from "./meeting-window-choice.js";
import type { NativeMeetingWindow } from "./native-provider-presentation.js";

const meet: NativeMeetingWindow = { application: "com.google.Chrome", processID: 10, windowID: 20, title: "Chrome — Meet - abc-defg-hij" };
it("requires the current title as well as the full native identity", () => {
  expect(sameCallWindow(meet, { ...meet })).toBe(true);
  for (const changed of [{ ...meet, title: "Invented document" }, { ...meet, windowID: 22 }, { ...meet, processID: 12 },
    { ...meet, application: "us.zoom.xos" as const }]) expect(sameCallWindow(meet, changed)).toBe(false);
});
it("validates the closed bounded catalogue without starting native audio", async () => {
  const list = vi.fn(async () => [meet]);
  expect(await readMeetingWindows(list, new AbortController().signal)).toEqual([meet]);
  await expect(readMeetingWindows(async () => [meet, meet], new AbortController().signal)).rejects.toThrow();
  await expect(readMeetingWindows(async () => Array.from({ length: 65 }, (_, n) => ({ ...meet, windowID: n + 1 })), new AbortController().signal)).rejects.toThrow();
});
it("cancels an outstanding catalogue and discards its late result", async () => {
  let resolve!: (values: readonly NativeMeetingWindow[]) => void;
  const pending = new Promise<readonly NativeMeetingWindow[]>(done => { resolve = done; });
  const abort = new AbortController(), list = vi.fn((signal: AbortSignal) => { expect(signal.aborted).toBe(false); return pending; });
  const result = readMeetingWindows(list, abort.signal), rejected = expect(result).rejects.toThrow();
  await Promise.resolve(); abort.abort(); await rejected;
  expect(list.mock.calls[0]![0].aborted).toBe(true); resolve([meet]); await Promise.resolve();
});
it("bounds a hung metadata read and aborts its native request", async () => {
  vi.useFakeTimers();
  try {
    let signal: AbortSignal | undefined;
    const result = readMeetingWindows(async next => { signal = next; return new Promise(() => undefined); }, new AbortController().signal);
    const rejected = expect(result).rejects.toThrow(); await Promise.resolve();
    await vi.advanceTimersByTimeAsync(CAPTURE_OPERATION_TIMEOUT_MS); await rejected;
    expect(signal?.aborted).toBe(true);
  } finally { vi.useRealTimers(); }
});
