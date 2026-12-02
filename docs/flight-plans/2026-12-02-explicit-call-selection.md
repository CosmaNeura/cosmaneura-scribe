# Explicit desktop call selection

Risk: Tier 2, because it changes which window's audio may enter a visit
recording. Scope: the desktop companion's meeting-window catalogue, preparation
handoff and DesktopProviderRecorder, plus two renderer comments. No schema,
Core, authentication configuration, deployment, or installed app change.

## Failure and correction

This supersedes the automatic selection in
`2026-10-16-automatic-call-selection.md`. A window title is
not evidence of a call: any page can set the title of its Chrome window to a
Meet call-code string, and native capture checks the bundle, process and
window, never the title. Main therefore no longer selects or recommends a
call from its title in preparation or in the recorder.

A call is selected only by the provider's deliberate choice, recorded as
`explicit` provenance in main. A preparation handoff is inherited only when its
row carries that provenance. Start and Resume refuse before any catalogue
re-read, mount, server start decision or native helper when the bound choice is
not explicit. The existing fresh application, process, window and title
recheck, the original-call fence and the native identity check are unchanged.
Reconnection still resumes only the identical, previously chosen call.

## Validation and recovery

Synthetic recorder, preparation and catalogue tests cover unique Meet and Zoom
titles among many windows, preparation handoff with and without a choice,
expired unused setup, changed/denied/revoked calls, reconnection and the
explicit path. Run the desktop companion and capture suites, desktop typecheck
and lint. No physical audio, deployed account or real window title is used.

Release control: next separately built desktop beta, after review and the
owner's release decision; this patch activates no release. Recovery is
reverting the patch and rebuilding from the resulting reviewed main; no data,
migration or stored recording depends on the previous behavior.
