import type { LanguageMode } from "./core-client";

export function consentScript(spanish: boolean, videoCall: boolean): string {
  return spanish ? videoCall
    ? "Voy a grabar nuestra llamada para poder concentrarme en usted — ¿está bien?"
    : "Voy a usar una grabadora para poder concentrarme en usted — ¿está bien?"
    : videoCall ? "I'm going to record our call so I can focus on you — is that okay?"
      : "I'm going to use a recorder so I can focus on you — is that okay?";
}

/** Clinician-facing copy on the consent screen; switches with EN/ES like the spoken script. */
export function secureProcessingCopy(spanish: boolean): string {
  return spanish
    ? "La grabación se procesa de forma segura para redactar la nota."
    : "Your recording is securely processed to draft the note.";
}

export function recordingPreparationMarkup(options: { isIOS: boolean; language: LanguageMode;
  modality: "in_person" | "virtual" | "phone"; audio: "microphone" | "meeting"; consentPreparation?: boolean }): string {
  return `<section class="provider-preparation${options.isIOS ? "" : " provider-preparation-desktop"}"><h1>Start recording</h1>
    <div class="provider-preparation-options">
    <p class="provider-audio-summary"><span data-audio-summary></span><button type="button" data-change-audio>Change</button></p>
    ${options.isIOS ? '' : `<p class="provider-preparation-label">Where is the patient?</p><div class="provider-source-cards">
      <button type="button" data-preparation-audio="microphone" aria-pressed="${options.audio === "microphone"}"><strong>In the room</strong><small>Uses this Mac's microphone</small></button>
      <button type="button" data-preparation-audio="meeting" aria-pressed="${options.audio === "meeting"}"><strong>On a video call</strong><small>Zoom, Google Meet or similar</small></button></div>`}
    <select name="modality" hidden><option value="in_person"${options.modality === "in_person" ? " selected" : ""}>In person</option><option value="virtual"${options.modality === "virtual" ? " selected" : ""}>Video call</option><option value="phone"${options.modality === "phone" ? " selected" : ""}>Phone call</option></select>
    ${options.isIOS ? '' : `<select name="desktop-audio" hidden><option value="microphone"${options.audio === "microphone" ? " selected" : ""}>Microphone</option><option value="meeting"${options.audio === "meeting" ? " selected" : ""}>Microphone and call audio</option></select>`}
    <div class="provider-required-access" data-preflight-required-access hidden>
      <p data-preflight-access-help role="status"></p>
      <button type="button" class="provider-text-link" data-preflight-access>Check recording access</button>
      <details class="provider-preparation-steps" data-preflight-repair hidden><summary>Show steps</summary><ol data-preflight-repair-steps></ol></details>
    </div>
    ${options.isIOS ? '' : `<div data-preflight-meeting hidden>
      <div class="provider-call-summary" data-preflight-call-summary aria-live="polite"><div><strong data-preflight-call-heading>Choose your call</strong><span data-preflight-call-title></span></div><button type="button" class="provider-text-link" data-preflight-call-change aria-expanded="false" aria-controls="provider-call-picker">Choose call</button></div>
      <div class="provider-call-picker" id="provider-call-picker" data-preflight-call-picker hidden><label>Which call?<select data-preflight-window><option value="">Choose your Zoom or Chrome window</option></select></label><div class="provider-call-picker-actions"><button type="button" class="provider-text-link" data-preflight-refresh>Refresh calls</button><button type="button" class="provider-text-link" data-preflight-call-done>Done</button></div></div>
      <p data-preflight-window-help role="status"></p></div>`}
    <p class="provider-start-help" data-recording-guidance></p>
    </div><div class="provider-start-action">
    <p class="provider-audio-summary" data-consent-progress aria-label="Consent steps">
      <span data-consent-step="1"><span aria-hidden="true">1</span> Read script</span>
      <span data-consent-step="2"><span aria-hidden="true">2</span> Confirm consent</span>
      <span data-consent-step="3"><span aria-hidden="true">3</span> Start recording</span>
    </p>
    <p class="provider-audio-summary" data-language-toggle>
      <span>EN/ES</span>
      <select name="language" data-language-toggle-select aria-label="Visit language EN or ES">
        <option value="en-US"${options.language === "en-US" ? " selected" : ""}>EN</option>
        <option value="en-US+es-US"${options.language === "en-US+es-US" ? " selected" : ""}>ES</option>
      </select>
    </p>
    <p class="provider-preparation-label">Ask the patient:</p><blockquote class="provider-consent-script" data-consent-script></blockquote>
    <p class="provider-consent-explanation" data-secure-processing>${secureProcessingCopy(options.language !== "en-US")}</p>
    <p class="provider-preparation-label" data-mic-check>Microphone check</p>
    <p class="provider-preparation-check"><span data-preflight-verdict role="status">Checking recording access…</span></p>
    <p class="provider-mic-check-hint">Uses the same readiness check as recording access. Live microphone levels appear after Start recording.</p>
    <label class="provider-consent"><input name="consent" type="checkbox">The patient said yes</label>
    <button data-workspace-action="prepare" aria-describedby="provider-start-consent" disabled>Start recording</button>
    <p class="provider-consent-explanation" id="provider-start-consent">${options.consentPreparation ? "Confirming consent prepares secure recording. Choose Start recording to turn on the microphone." : "Recording starts after you confirm consent."}</p>
    <p data-recording-preparation-status role="status" hidden></p>
    <button class="provider-text-link" data-workspace-action="cancel-recording-action" hidden>Cancel</button>
    </div>
    <details class="provider-preparation-details" data-preflight-details><summary>Recording access and microphone details</summary>
      <p data-preflight-details-help>Microphone readiness is shown in the Microphone check above. Live levels appear after consent and recording starts.</p>
      <button type="button" class="provider-text-link" data-preflight-access-optional hidden>Check recording access</button>
    </details>
    <dialog class="provider-audio-dialog" data-audio-settings aria-labelledby="provider-audio-title"><h2 id="provider-audio-title">Microphone</h2>
      <div class="provider-recording-fields"><label>Which microphone?<select data-preflight-input><option value="">Checking available microphones…</option></select></label><input name="microphone" value="built_in" type="hidden"></div>
      <p>Scribe remembers your settings for next time. Use EN/ES on the consent screen for visit language.</p><button class="provider-primary" type="button" data-audio-done>Done</button></dialog>
  </section><p class="provider-support">Still stuck? Email <a href="mailto:dev@cosmaneura.com">dev@cosmaneura.com</a></p>`;
}
