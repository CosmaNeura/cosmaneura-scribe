/* global document, window, getComputedStyle, innerHeight */
import { expect, test } from "@playwright/test";
import { installNoteServer } from "../support/note-server.mjs";

const title = "Pat Example";
const fields = {
  Subjective: "Synthetic observation for header spacing.",
  Objective: Array.from({ length: 20 }, (_, i) => `Synthetic finding ${i + 1}.`).join("\n"),
  Assessment: "Synthetic assessment.",
  Plan: "No treatment plan discussed.",
};

async function openNoteReview(page, context, baseURL, { width, height, safeTop, largeText = false, visitTitle = title }) {
  const server = await installNoteServer(context, { origin: baseURL, visitTitle, fields });
  await page.setViewportSize({ width, height });
  const devtools = await context.newCDPSession(page);
  await devtools.send("Emulation.setSafeAreaInsetsOverride", { insets: { top: safeTop, bottom: 34, left: 0, right: 0 } });
  await page.goto("/e2e/fixtures/provider-note.html?dashboard-review");
  // Match production Cosmas/iPhone shell: content starts below the safe-area inset.
  await page.addStyleTag({ content: "html { background:#f1f5f2; } body { margin:0; padding:env(safe-area-inset-top,0px) env(safe-area-inset-right,0px) env(safe-area-inset-bottom,0px) env(safe-area-inset-left,0px); background:#f1f5f2; }" });
  if (largeText) await page.addStyleTag({ content: "html { font-size:24px; }" });
  await page.locator(`[data-workspace-action="open"][data-appointment="${server.scope.appointmentRef}"]`).click();
  await page.getByRole("button", { name: "Review draft note", exact: true }).click();
  await page.locator(".provider-note-heading h1").waitFor();
  return server;
}

function layoutMetrics(safeTop) {
  const bar = document.querySelector(".provider-note-actions");
  const titleEl = document.querySelector(".provider-note-heading h1");
  const headingRoot = document.querySelector(".provider-note-heading");
  const back = document.querySelector('[data-workspace-action="encounters"]');
  const refresh = document.querySelector('[data-workspace-action="refresh-visit"]');
  const headerRect = bar.getBoundingClientRect();
  const titleRect = titleEl.getBoundingClientRect();
  const backRect = back?.getBoundingClientRect() ?? { top: 0, bottom: 0, height: 0 };
  const refreshRect = refresh?.getBoundingClientRect() ?? { top: 0, bottom: 0, height: 0 };
  const cover = getComputedStyle(document.documentElement, "::before");
  const midVisible = [4, titleRect.height / 2, titleRect.height - 4].every(y =>
    titleEl.contains(document.elementFromPoint(titleRect.x + titleRect.width / 2, titleRect.y + y)));
  const pointClearOfCover = (el, y) => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const hit = document.elementFromPoint(r.x + r.width / 2, y);
    return el === hit || el.contains(hit);
  };
  const inlineStyled = [...bar.querySelectorAll("*"), bar, headingRoot, titleEl, back, refresh]
    .filter(Boolean)
    .some(node => node.hasAttribute?.("style"));
  return {
    scrollY: window.scrollY,
    innerHeight,
    safeTop,
    stickyTop: getComputedStyle(bar).top,
    stickyBackground: getComputedStyle(bar).backgroundColor,
    stickyZ: Number(getComputedStyle(bar).zIndex),
    headerRect: { top: headerRect.top, bottom: headerRect.bottom, height: headerRect.height },
    titleRect: { top: titleRect.top, bottom: titleRect.bottom, height: titleRect.height },
    gap: titleRect.top - headerRect.bottom,
    titleBelowBar: titleRect.top >= headerRect.bottom,
    midVisible,
    inlineStyled,
    backRect: { top: backRect.top, bottom: backRect.bottom, height: backRect.height },
    refreshRect: { top: refreshRect.top, bottom: refreshRect.bottom, height: refreshRect.height },
    backBelowSafeArea: backRect.top >= safeTop,
    refreshBelowSafeArea: refreshRect.top >= safeTop,
    backUnobscured: pointClearOfCover(back, backRect.top + Math.min(8, Math.max(backRect.height, 1) / 2)),
    refreshUnobscured: pointClearOfCover(refresh, refreshRect.top + Math.min(8, Math.max(refreshRect.height, 1) / 2)),
    cover: {
      content: cover.content,
      position: cover.position,
      top: cover.top,
      left: cover.left,
      right: cover.right,
      height: cover.height,
      backgroundColor: cover.backgroundColor,
      pointerEvents: cover.pointerEvents,
      zIndex: cover.zIndex,
    },
  };
}

for (const safeTop of [47, 59]) {
  test(`iPhone note review keeps Back/Refresh and title clear of safe-area chrome at ${safeTop}px inset`, async ({ context, page, baseURL }, testInfo) => {
    const server = await openNoteReview(page, context, baseURL, { width: 390, height: 844, safeTop });
    const header = page.locator(".provider-note-actions");
    const heading = page.getByRole("heading", { name: title, exact: true });
    const back = page.getByRole("button", { name: "Back to encounters", exact: true });
    const refresh = page.getByRole("button", { name: "Refresh current visit", exact: true });
    await expect(header).toBeVisible();
    await expect(heading).toBeVisible();
    await expect(back).toBeVisible();
    await expect(refresh).toBeVisible();
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);

    const initial = await page.evaluate(layoutMetrics, safeTop);
    await page.screenshot({ path: testInfo.outputPath(`note-review-header-initial-${safeTop}.png`) });
    await testInfo.attach(`note-review-header-layout-${safeTop}`, { body: JSON.stringify(initial), contentType: "application/json" });

    expect(initial.scrollY).toBe(0);
    expect(initial.stickyTop).toBe(`${safeTop}px`);
    expect(initial.stickyBackground).toBe("rgb(241, 245, 242)");
    expect(initial.stickyZ).toBeGreaterThanOrEqual(3);
    expect(initial.headerRect.height).toBeGreaterThan(0);
    expect(initial.titleRect.height).toBeGreaterThan(0);
    expect(initial.titleBelowBar).toBe(true);
    expect(initial.titleRect.top).toBeGreaterThanOrEqual(initial.headerRect.bottom);
    expect(initial.gap).toBeGreaterThanOrEqual(12);
    expect(initial.midVisible).toBe(true);
    expect(initial.inlineStyled).toBe(false);
    expect(initial.backRect.height).toBeGreaterThan(0);
    expect(initial.refreshRect.height).toBeGreaterThan(0);
    expect(initial.backBelowSafeArea).toBe(true);
    expect(initial.refreshBelowSafeArea).toBe(true);
    expect(initial.backUnobscured).toBe(true);
    expect(initial.refreshUnobscured).toBe(true);
    expect(initial.cover.content).not.toBe("none");
    expect(initial.cover.position).toBe("fixed");
    expect(initial.cover.top).toBe("0px");
    expect(initial.cover.left).toBe("0px");
    expect(initial.cover.right).toBe("0px");
    expect(Number.parseFloat(initial.cover.height)).toBe(safeTop);
    expect(initial.cover.backgroundColor).toBe("rgb(241, 245, 242)");
    expect(initial.cover.pointerEvents).toBe("none");
    expect(Number(initial.cover.zIndex)).toBeGreaterThanOrEqual(3);

    // Park exactly where the Save bar first sticks so the title is still the
    // content below it — the sticky-state non-overlap the live defect needed.
    const stickTop = Math.max(0, Math.ceil(initial.headerRect.top - safeTop));
    await page.evaluate(top => window.scrollTo({ top, left: 0, behavior: "instant" }), stickTop);
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(stickTop);
    await expect(header).toBeInViewport({ ratio: 1 });
    const stuck = await page.evaluate(layoutMetrics, safeTop);
    await testInfo.attach(`note-review-header-stuck-${safeTop}`, { body: JSON.stringify(stuck), contentType: "application/json" });
    expect(stuck.scrollY).toBe(stickTop);
    expect(stuck.stickyTop).toBe(`${safeTop}px`);
    expect(stuck.headerRect.top).toBeGreaterThanOrEqual(safeTop);
    expect(stuck.headerRect.top).toBeLessThanOrEqual(safeTop + 1);
    expect(stuck.headerRect.height).toBeGreaterThan(0);
    expect(stuck.titleRect.height).toBeGreaterThan(0);
    expect(stuck.titleBelowBar).toBe(true);
    expect(stuck.titleRect.top).toBeGreaterThanOrEqual(stuck.headerRect.bottom);
    expect(stuck.gap).toBeGreaterThanOrEqual(12);
    expect(stuck.midVisible).toBe(true);
    expect(stuck.cover.position).toBe("fixed");
    expect(stuck.cover.top).toBe("0px");
    expect(stuck.cover.left).toBe("0px");
    expect(stuck.cover.right).toBe("0px");
    expect(Number.parseFloat(stuck.cover.height)).toBe(safeTop);
    expect(stuck.cover.backgroundColor).toBe("rgb(241, 245, 242)");
    expect(stuck.cover.pointerEvents).toBe("none");
    expect(Number(stuck.cover.zIndex)).toBeGreaterThanOrEqual(3);
    expect(stuck.inlineStyled).toBe(false);

    // Farther scroll: sticky chrome and full-width safe-area cover stay put.
    await page.mouse.move(4, 800);
    await page.mouse.wheel(0, 900);
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(stickTop + 100);
    await expect(header).toBeInViewport({ ratio: 1 });
    const scrolled = await page.evaluate(layoutMetrics, safeTop);
    expect(scrolled.scrollY).toBeGreaterThan(stickTop + 100);
    expect(scrolled.stickyTop).toBe(`${safeTop}px`);
    expect(scrolled.headerRect.top).toBeGreaterThanOrEqual(safeTop);
    expect(scrolled.headerRect.height).toBeGreaterThan(0);
    expect(scrolled.cover.position).toBe("fixed");
    expect(Number.parseFloat(scrolled.cover.height)).toBe(safeTop);
    expect(scrolled.cover.backgroundColor).toBe("rgb(241, 245, 242)");
    expect(scrolled.cover.pointerEvents).toBe("none");
    expect(scrolled.inlineStyled).toBe(false);
    server.assertHealthy();
  });
}

test("compact iPhone note review parks the patient title fully below the sticky Save bar", async ({ context, page, baseURL }, testInfo) => {
  const longTitle = "Scribe Lab Synthetic Long Identity for Note Review 20261026";
  const server = await openNoteReview(page, context, baseURL, {
    width: 390, height: 360, safeTop: 47, largeText: true, visitTitle: longTitle,
  });
  const header = page.locator(".provider-note-actions");
  const heading = page.getByRole("heading", { name: longTitle, exact: true });
  await expect(header).toBeVisible();
  await expect(heading).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);

  const compact = await page.evaluate(layoutMetrics, 47);
  await page.screenshot({ path: testInfo.outputPath("note-review-header-compact.png") });
  await testInfo.attach("note-review-header-compact-layout", { body: JSON.stringify(compact), contentType: "application/json" });

  expect(compact.scrollY).toBeGreaterThan(0);
  expect(compact.stickyTop).toBe("47px");
  expect(compact.headerRect.top).toBeGreaterThanOrEqual(47);
  expect(compact.headerRect.height).toBeGreaterThan(0);
  expect(compact.titleRect.height).toBeGreaterThan(0);
  expect(compact.titleBelowBar).toBe(true);
  expect(compact.titleRect.top).toBeGreaterThanOrEqual(compact.headerRect.bottom);
  expect(compact.titleRect.bottom).toBeLessThanOrEqual(compact.innerHeight);
  expect(compact.midVisible).toBe(true);
  expect(compact.gap).toBeGreaterThanOrEqual(12);
  expect(compact.cover.position).toBe("fixed");
  expect(Number.parseFloat(compact.cover.height)).toBe(47);
  expect(compact.inlineStyled).toBe(false);
  server.assertHealthy();
});
