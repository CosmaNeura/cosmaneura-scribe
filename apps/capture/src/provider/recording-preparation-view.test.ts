import { expect, it } from "vitest";
import { consentScript, recordingPreparationMarkup, secureProcessingCopy } from "./recording-preparation-view";

it("requires a fresh unchecked consent confirmation for each start screen", () => {
  const html = recordingPreparationMarkup({ isIOS: true, language: "en-US", modality: "in_person", audio: "microphone" });
  expect(html).toContain('name="consent" type="checkbox"');
  expect(html).not.toContain('type="checkbox" checked');
  expect(html).toContain('aria-describedby="provider-start-consent" disabled');
  expect(html).toContain("The patient said yes");
  expect(html).not.toContain("Where is the patient?");
});

it("shows a numbered 3-step consent progress flow", () => {
  const html = recordingPreparationMarkup({ isIOS: true, language: "en-US", modality: "in_person", audio: "microphone" });
  expect(html).toContain('class="provider-audio-summary" data-consent-progress aria-label="Consent steps"');
  expect(html).toContain('data-consent-step="1"');
  expect(html).toContain("1</span> Read script");
  expect(html).toContain('data-consent-step="2"');
  expect(html).toContain("2</span> Confirm consent");
  expect(html).toContain('data-consent-step="3"');
  expect(html).toContain("3</span> Start recording");
  expect(html).toContain('<span data-consent-step="1">');
  expect(html).not.toContain('<li data-consent-step');
  const progress = html.indexOf("data-consent-progress");
  const script = html.indexOf('data-consent-script');
  const consent = html.indexOf('name="consent"');
  const start = html.indexOf('data-workspace-action="prepare"');
  expect(progress).toBeGreaterThan(-1);
  expect(progress).toBeLessThan(script);
  expect(script).toBeLessThan(consent);
  expect(consent).toBeLessThan(start);
});

it("renders consent markup without inline style attributes", () => {
  const ios = recordingPreparationMarkup({ isIOS: true, language: "en-US", modality: "in_person", audio: "microphone" });
  const desktop = recordingPreparationMarkup({ isIOS: false, language: "en-US+es-US", modality: "virtual", audio: "meeting" });
  for (const html of [ios, desktop]) {
    expect(html).not.toContain("style=");
    expect(html).not.toMatch(/\sstyle\s*=/i);
  }
});

it("keeps the same consent copy and unchecked consent gate", () => {
  const ios = recordingPreparationMarkup({ isIOS: true, language: "en-US", modality: "in_person", audio: "microphone" });
  const desktop = recordingPreparationMarkup({ isIOS: false, language: "en-US", modality: "virtual", audio: "meeting" });
  for (const html of [ios, desktop]) {
    expect(html).toContain("The patient said yes");
    expect(html).toContain("Ask the patient:");
    expect(html).toContain('name="consent" type="checkbox"');
    expect(html).not.toContain('type="checkbox" checked');
    expect(html).toContain("Recording starts after you confirm consent.");
    expect(html).not.toContain("I agree to the terms");
    expect(html).not.toContain("agreement");
  }
});

it("uses the requested room/call consent scripts and Spanish wording", () => {
  expect(consentScript(false, false)).toContain("use a recorder");
  expect(consentScript(false, true)).toContain("record our call");
  expect(consentScript(true, true)).toContain("grabar nuestra llamada");
  expect(consentScript(true, false)).toContain("usar una grabadora");
});

it("states that recording is securely processed to draft the note (EN and ES)", () => {
  const en = recordingPreparationMarkup({ isIOS: true, language: "en-US", modality: "in_person", audio: "microphone" });
  expect(en).toContain('data-secure-processing');
  expect(en).toContain("Your recording is securely processed to draft the note.");
  expect(secureProcessingCopy(false)).toBe("Your recording is securely processed to draft the note.");
  const es = recordingPreparationMarkup({ isIOS: true, language: "en-US+es-US", modality: "in_person", audio: "microphone" });
  expect(es).toContain("La grabación se procesa de forma segura para redactar la nota.");
  expect(secureProcessingCopy(true)).toBe("La grabación se procesa de forma segura para redactar la nota.");
  expect(en).toContain("1</span> Read script");
  expect(en).toContain("2</span> Confirm consent");
  expect(en).toContain("3</span> Start recording");
  // Keep the extra sentence after Start so the 780×760 consent viewport still fits.
  expect(en.indexOf('data-workspace-action="prepare"')).toBeLessThan(en.indexOf("data-secure-processing"));
});

it("shows a visible EN/ES language toggle on the consent screen", () => {
  const html = recordingPreparationMarkup({ isIOS: true, language: "en-US", modality: "in_person", audio: "microphone" });
  expect(html).toContain('data-language-toggle');
  expect(html).toContain("<span>EN/ES</span>");
  expect(html).toContain('name="language" data-language-toggle-select aria-label="Visit language EN or ES"');
  expect(html).toContain('value="en-US" selected>EN</option>');
  expect(html).toContain('value="en-US+es-US">ES</option>');
  expect(html).not.toContain("<label for=\"provider-language-toggle\"");
  const toggle = html.indexOf("data-language-toggle");
  const start = html.indexOf('data-workspace-action="prepare"');
  const dialog = html.indexOf("data-audio-settings");
  expect(toggle).toBeGreaterThan(-1);
  expect(toggle).toBeLessThan(start);
  expect(toggle).toBeLessThan(dialog);
  expect(html).not.toContain("What language is the visit in?");
  const spanish = recordingPreparationMarkup({ isIOS: true, language: "en-US+es-US", modality: "in_person", audio: "microphone" });
  expect(spanish).toContain('value="en-US+es-US" selected>ES</option>');
});

it("places a mic-level readiness check before the start button", () => {
  const html = recordingPreparationMarkup({ isIOS: true, language: "en-US", modality: "in_person", audio: "microphone" });
  expect(html).toContain('data-mic-check');
  expect(html).toContain("Microphone check");
  expect(html).toContain('data-preflight-verdict role="status"');
  expect(html).toContain("Uses the same readiness check as recording access");
  expect(html).toContain("Live microphone levels appear after Start recording");
  expect(html).not.toContain('class="provider-mic-check"');
  const mic = html.indexOf("data-mic-check");
  const consent = html.indexOf('name="consent"');
  const start = html.indexOf('data-workspace-action="prepare"');
  expect(mic).toBeGreaterThan(-1);
  expect(mic).toBeLessThan(start);
  expect(consent).toBeLessThan(start);
  // No live pre-consent level meter hook in this view; readiness uses data-preflight-verdict.
  expect(html).not.toContain("data-preflight-level");
  expect(html).not.toContain("Speak to check");
});

it("offers explicit access setup without a pre-consent level meter", () => {
  const html = recordingPreparationMarkup({ isIOS: false, language: "en-US", modality: "virtual", audio: "meeting" });
  expect(html).toContain('type="button" class="provider-text-link" data-preflight-access');
  expect(html).toContain("Microphone readiness is shown in the Microphone check above");
  expect(html).toContain("data-mic-check");
  expect(html).not.toContain("data-preflight-level");
  expect(html).not.toContain("Speak to check");
});

it("keeps the desktop call picker behind a separate explicit choice action", () => {
  const html = recordingPreparationMarkup({ isIOS: false, language: "en-US", modality: "virtual", audio: "meeting" });
  expect(html).toContain("data-preflight-call-heading>Choose your call");
  expect(html).toContain('data-preflight-call-change aria-expanded="false" aria-controls="provider-call-picker"');
  expect(html).toContain('data-preflight-call-picker hidden');
  expect(html).toContain("data-preflight-call-done>Done");
  expect(html).toContain('name="consent" type="checkbox"');
  expect(html).not.toContain('type="checkbox" checked');
  expect(html).toContain('aria-describedby="provider-start-consent" disabled');
  expect(recordingPreparationMarkup({ isIOS: true, language: "en-US", modality: "in_person", audio: "microphone" })).not.toContain("data-preflight-call");
});

it("keeps optional access details after consent and the primary Start action", () => {
  const html = recordingPreparationMarkup({ isIOS: false, language: "en-US", modality: "virtual", audio: "meeting" });
  const start = html.indexOf('data-workspace-action="prepare"');
  expect(html.indexOf('name="consent"')).toBeLessThan(start);
  expect(html.indexOf('data-preflight-details')).toBeGreaterThan(start);
  expect(html).toContain('data-preflight-required-access hidden');
  expect(html).toContain('data-preflight-repair hidden><summary>Show steps</summary><ol');
  expect(html).toContain('data-preflight-access-optional hidden');
  expect(html).not.toContain('type="checkbox" checked');
});
