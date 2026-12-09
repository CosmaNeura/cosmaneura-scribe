/* global window */
import { expect, test } from "@playwright/test";

const forbiddenCopy = [
  "Complete practice setup",
  "Finish Scribe activation",
  "billing",
  "agreement",
  "Accept terms",
  "Create practice",
];

async function assertNoNewGate(page) {
  const text = await page.locator("body").innerText();
  for (const phrase of forbiddenCopy) {
    expect(text.toLowerCase()).not.toContain(phrase.toLowerCase());
  }
}

test("existing Mac clinician reaches Today's patients and can start a visit with no new gate", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(() => {
    window.mediaRequests = 0;
    for (const name of ["getUserMedia", "getDisplayMedia"]) {
      Object.defineProperty(navigator.mediaDevices, name, {
        value: async () => { window.mediaRequests += 1; throw new Error("No recording in access regression"); },
      });
    }
  });
  await page.goto("/e2e/fixtures/optional-dob.html?platform=desktop&recents");
  await expect(page.getByRole("heading", { name: "Today's patients", exact: true })).toBeVisible();
  await assertNoNewGate(page);
  const row = page.locator('[data-visit-ref="appointment_01j00000000000000000000000"]');
  await row.getByRole("button", { name: "Start", exact: true }).click();
  await expect(page.getByRole("button", { name: "Start recording", exact: true })).toBeVisible();
  await assertNoNewGate(page);
  expect(await page.evaluate(() => window.mediaRequests)).toBe(0);
});

test("existing iPhone beta account reaches Today's patients and can start a visit with no new gate", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => {
    window.mediaRequests = 0;
    for (const name of ["getUserMedia", "getDisplayMedia"]) {
      Object.defineProperty(navigator.mediaDevices, name, {
        value: async () => { window.mediaRequests += 1; throw new Error("No recording in access regression"); },
      });
    }
  });
  await page.goto("/e2e/fixtures/optional-dob.html?platform=ios&recents");
  await expect(page.getByRole("heading", { name: "Today's patients", exact: true })).toBeVisible();
  await assertNoNewGate(page);
  const row = page.locator('[data-visit-ref="appointment_01j00000000000000000000000"]');
  await row.getByRole("button", { name: "Start", exact: true }).click();
  await expect(page.getByRole("button", { name: "Start recording", exact: true })).toBeVisible();
  await assertNoNewGate(page);
  expect(await page.evaluate(() => window.mediaRequests)).toBe(0);
});

test("after session-expired sign-in an existing account returns to Today's patients with no new gate", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/e2e/fixtures/provider-account.html");
  await expect(page.getByRole("heading", { name: "Today's patients", exact: true })).toBeVisible();
  await page.locator(".provider-account-menu summary").click();
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  await expect(page.getByRole("button", { name: "Sign in", exact: true })).toBeVisible();
  await assertNoNewGate(page);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Today's patients", exact: true })).toBeVisible();
  await assertNoNewGate(page);
});
