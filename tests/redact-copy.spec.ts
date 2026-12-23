// What "copy boxes to all pages" may and may not take away.
//
// The rule is one-sided on purpose. Leaving a stale box costs the person a
// click; removing a box they relied on uncovers something private without
// saying so. So a repeat copy replaces only its own earlier, untouched copies.

import { expect, test, type Page } from "@playwright/test";
import { copyRegions, type Rect } from "../src/lib/regions";
import {
  DISPLACED,
  DISPLACED_RECTS,
  extractPageImages,
  makeDisplacedPdf,
} from "./fixtures";
import { downloadBytes, dragBox, inset, openTool, sampleRect } from "./helpers";

const box = (x: number, extra: Partial<Rect> = {}): Rect => ({
  x,
  y: 0.1,
  w: 0.2,
  h: 0.05,
  ...extra,
});
const xs = (s: { regions: Rect[] }) => s.regions.map((r) => r.x);

test.describe("the merge", () => {
  test("adds to what is there, and a second copy changes nothing", () => {
    const a = { regions: [box(0.1), box(0.2)] };
    const b = { regions: [box(0.5), box(0.6, { found: "text:jane" })] };
    const c = { regions: [] };
    expect(copyRegions(a, [a, b, c])).toBe(2);
    expect(xs(b)).toEqual([0.5, 0.6, 0.1, 0.2]);
    expect(xs(c)).toEqual([0.1, 0.2]);
    expect(b.regions[1].found).toBe("text:jane");
    const before = structuredClone([a, b, c]);
    expect(copyRegions(a, [a, b, c])).toBe(0);
    expect([a, b, c]).toEqual(before);
  });

  test("copies are independent of their source, and never count as matches", () => {
    const a = { regions: [box(0.1, { found: "text:jane" })] };
    const b = { regions: [] as Rect[] };
    copyRegions(a, [a, b]);
    expect(b.regions[0].found).toBeUndefined();
    b.regions[0].x = 0.9;
    expect(a.regions[0].x).toBe(0.1);
  });

  test("copying again after moving the source replaces the earlier copy", () => {
    const a = { regions: [box(0.1), box(0.2)] };
    const b = { regions: [box(0.5)] };
    copyRegions(a, [a, b]);
    a.regions[0] = { ...a.regions[0], x: 0.15 };
    copyRegions(a, [a, b]);
    expect(xs(b)).toEqual([0.5, 0.2, 0.15]);
  });

  test("a match in the same place doesn't stand in for the copy", () => {
    const a = { regions: [box(0.1)] };
    const b = { regions: [box(0.1, { found: "text:jane" })] };
    copyRegions(a, [a, b]);
    // Removing the group now still leaves the copied box.
    expect(b.regions.filter((r) => !r.found)).toHaveLength(1);
  });

  test("a copy two pages rely on outlives a change to one of them", () => {
    const a = { regions: [box(0.1)] };
    const b = { regions: [] as Rect[] };
    const c = { regions: [] as Rect[] };
    const all = [a, b, c];
    copyRegions(a, all);
    copyRegions(b, all); // from page 2's copy: same place, nothing doubled
    expect([a, b, c].map((s) => s.regions.length)).toEqual([1, 1, 1]);
    a.regions[0] = { ...a.regions[0], x: 0.3 };
    copyRegions(a, all);
    expect(xs(c)).toEqual([0.1, 0.3]);
  });
});

async function openDisplaced(page: Page, pages = 3) {
  await openTool(page, "/redact-pdf/");
  await page.locator('[data-el="file-input"]').setInputFiles({
    name: "letters.pdf",
    mimeType: "application/pdf",
    buffer: Buffer.from(await makeDisplacedPdf(Array(pages).fill([595, 842]))),
  });
  await expect(page.locator('[data-panel="editor"]')).toBeVisible();
}
async function goTo(page: Page, n: number, of = 3) {
  await page.locator(`[data-thumb="${n - 1}"]`).click();
  await expect(page.locator('[data-el="widget-title"]')).toHaveText(
    `Page ${n} of ${of}`,
  );
}
const badge = (page: Page, n: number) =>
  page.locator(`[data-thumb="${n - 1}"] .strip-badge`);

test("a copy adjusted by hand is kept when the source is copied again", async ({
  page,
}) => {
  const { header, name2, manual } = DISPLACED_RECTS;
  await openDisplaced(page);
  const stage = page.locator('[data-el="stage"]');
  const copy = page.locator('[data-el="apply-all-btn"]');

  await dragBox(page, stage, header);
  await copy.click();

  // On page 2, drag the copied box down onto that page's own private line.
  await goTo(page, 2);
  const mid = (r: Rect) => ({
    x: r.x + r.w / 2,
    y: r.y + r.h / 2,
  });
  await dragBox(page, stage, {
    ...mid(header),
    w: 0,
    h: mid(manual).y - mid(header).y,
  });
  await expect(badge(page, 2)).toHaveText("1");

  // Back on page 1, the header box moves to where pages 2 and 3 have the name.
  await goTo(page, 1);
  await dragBox(page, stage, {
    ...mid(header),
    w: 0,
    h: mid(name2).y - mid(header).y,
  });
  await copy.click();
  await expect(badge(page, 1)).toHaveText("1");
  // Page 2 keeps the box that was dragged there; page 3's stale copy is gone.
  await expect(badge(page, 2)).toHaveText("2");
  await expect(badge(page, 3)).toHaveText("1");

  await page.locator('[data-el="apply-btn"]').click();
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.locator('[data-el="download-btn"]').click(),
  ]);
  const images = await extractPageImages(await downloadBytes(download));
  const lum = (i: number, r: Rect) =>
    sampleRect(page, images[i], "image/jpeg", inset(r, 0.05));
  expect((await lum(1, manual)).max, "the adjusted copy").toBeLessThan(24);
  expect((await lum(1, name2)).max, "page 2's new copy").toBeLessThan(24);
  expect((await lum(2, name2)).max, "page 3's new copy").toBeLessThan(24);
  expect((await lum(2, header)).mean, "no stale copy").toBeGreaterThan(150);
});

test("removing a found group leaves drawn and copied boxes alone", async ({
  page,
}) => {
  await openDisplaced(page, 2);
  const stage = page.locator('[data-el="stage"]');
  await page.locator('[data-el="find-input"]').fill(DISPLACED.name);
  await page.locator('[data-el="find-btn"]').click();
  await expect(badge(page, 2)).toHaveText("1");
  await dragBox(page, stage, DISPLACED_RECTS.header);
  await page.locator('[data-el="apply-all-btn"]').click();
  await expect(badge(page, 2)).toHaveText("3");

  // Page 1's match goes from page 1 and page 2. The copy of it on page 2 is
  // the person's own box now, so it stays along with the header.
  await page.locator('[data-el="find-list"] .find-x').click();
  await expect(badge(page, 1)).toHaveText("1");
  await expect(badge(page, 2)).toHaveText("2");
});
