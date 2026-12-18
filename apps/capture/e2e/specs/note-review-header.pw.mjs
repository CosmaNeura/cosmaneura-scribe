/* global document, window, getComputedStyle */
import { expect, test } from "@playwright/test";
import { installNoteServer } from "../support/note-server.mjs";

const title = "Pat Example";
const fields = {
  Subjective: "Synthetic observation for header spacing.",
  Objective: Array.from({ length: 20 }, (_, i) => `Synthetic finding ${i + 1}.`).join("\n"),
  Assessment: "Synthetic assessment.",
  Plan: "No treatment plan discussed.",
};

test("iPhone note review keeps patient title below sticky Save bar without inline styles", async ({ context, page, baseURL }, testInfo) => {
  const server = await installNoteServer(context, { origin: baseURL, visitTitle: title, fields });
  await page.setViewportSize({ width: 390, height: 844 });
  const devtools = await context.newCDPSession(page);
  await devtools.send("Emulation.setSafeAreaInsetsOverride", { insets: { top: 47, bottom: 34, left: 0, right: 0 } });
  await page.goto("/e2e/fixtures/provider-note.html?dashboard-review");
  await page.locator(`[data-workspace-action="open"][data-appointment="${server.scope.appointmentRef}"]`).click();
  await page.getByRole("button", { name: "Review draft note", exact: true }).click();

  const header = page.locator(".provider-note-actions");
  const heading = page.getByRole("heading", { name: title, exact: true });
  await expect(header).toBeVisible();
  await expect(heading).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);

  const layout = await page.evaluate(() => {
    const bar = document.querySelector(".provider-note-actions");
    const titleEl = document.querySelector(".provider-note-heading h1");
    const headingRoot = document.querySelector(".provider-note-heading");
    const headerRect = bar.getBoundingClientRect();
    const titleRect = titleEl.getBoundingClientRect();
    const midVisible = [4, titleRect.height / 2, titleRect.height - 4].every(y =>
      titleEl.contains(document.elementFromPoint(titleRect.x + titleRect.width / 2, titleRect.y + y)));
    const inlineStyled = [...bar.querySelectorAll("*"), bar, headingRoot, titleEl]
      .some(node => node?.hasAttribute?.("style"));
    return {
      scrollY: window.scrollY,
      headerRect: { top: headerRect.top, bottom: headerRect.bottom, height: headerRect.height },
      titleRect: { top: titleRect.top, bottom: titleRect.bottom, height: titleRect.height },
      gap: titleRect.top - headerRect.bottom,
      midVisible,
      inlineStyled,
      stickyTop: getComputedStyle(bar).top,
      stickyBackground: getComputedStyle(bar).backgroundColor,
      stickyZ: getComputedStyle(bar).zIndex,
    };
  });

  await page.screenshot({ path: testInfo.outputPath("note-review-header-initial.png") });
  await testInfo.attach("note-review-header-layout", { body: JSON.stringify(layout), contentType: "application/json" });

  expect(layout.scrollY).toBe(0);
  expect(layout.headerRect.height).toBeGreaterThan(0);
  expect(layout.titleRect.height).toBeGreaterThan(0);
  expect(layout.titleRect.top).toBeGreaterThanOrEqual(layout.headerRect.bottom);
  expect(layout.gap).toBeGreaterThanOrEqual(12);
  expect(layout.midVisible).toBe(true);
  expect(layout.inlineStyled).toBe(false);
  expect(layout.stickyBackground).toBe("rgb(241, 245, 242)");
  expect(Number(layout.stickyZ)).toBeGreaterThanOrEqual(3);

  // After scroll, the sticky bar stays opaque in the safe-area band and keeps covering content behind it.
  await page.mouse.move(4, 800);
  await page.mouse.wheel(0, 900);
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(200);
  await expect(header).toBeInViewport({ ratio: 1 });
  const scrolled = await page.evaluate(() => {
    const bar = document.querySelector(".provider-note-actions");
    const rect = bar.getBoundingClientRect();
    const above = document.elementFromPoint(rect.left + rect.width / 2, Math.max(1, rect.top - 8));
    return {
      top: rect.top,
      background: getComputedStyle(bar).backgroundColor,
      aboveIsBarOrSafeFill: !above || bar === above || bar.contains(above) || above === document.documentElement || above === document.body,
    };
  });
  expect(scrolled.top).toBeGreaterThanOrEqual(47);
  expect(scrolled.background).toBe("rgb(241, 245, 242)");
  server.assertHealthy();
});
