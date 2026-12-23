// Undo, and what the editor says before and after a bulk copy.
//
// Boxes live inside the widget's closure, so these tests read them the way a
// person does: from the page strip's badges and from the pixels on the stage.

import { expect, test, type Locator, type Page } from "@playwright/test";
import {
  CONTROL_RECT,
  DISPLACED,
  DISPLACED_RECTS,
  SECRET_RECT,
  makeDisplacedPdf,
  makeTestPng,
} from "./fixtures";
import { dragBox, openTool, type NRect } from "./helpers";

const A4: [number, number] = [595, 842];

async function openPdf(page: Page, sizes: [number, number][] = [A4, A4, A4]) {
  await openTool(page, "/redact-pdf/");
  await page.locator('[data-el="file-input"]').setInputFiles({
    name: "letters.pdf",
    mimeType: "application/pdf",
    buffer: Buffer.from(await makeDisplacedPdf(sizes)),
  });
  await expect(page.locator('[data-panel="editor"]')).toBeVisible();
}
async function openImages(page: Page, sizes: [number, number][]) {
  await openTool(page, "/redact-image/");
  await page.locator('[data-el="file-input"]').setInputFiles(
    sizes.map(([w, h], i) => ({
      name: `photo-${i + 1}.png`,
      mimeType: "image/png",
      buffer: Buffer.from(makeTestPng(w, h)),
    })),
  );
  await expect(page.locator('[data-panel="editor"]')).toBeVisible();
}
const el = (page: Page, name: string) => page.locator(`[data-el="${name}"]`);
const badge = (page: Page, n: number) =>
  page.locator(`[data-thumb="${n - 1}"] .strip-badge`);
async function goTo(page: Page, n: number, title: string) {
  await page.locator(`[data-thumb="${n - 1}"]`).click();
  await expect(el(page, "widget-title")).toHaveText(title);
}
const centre = (r: NRect) => ({ x: r.x + r.w / 2, y: r.y + r.h / 2 });
/** Drag the box over `from` by (dx, dy). */
const move = (page: Page, stage: Locator, from: NRect, dx: number, dy: number) =>
  dragBox(page, stage, { ...centre(from), w: dx, h: dy });

/** Is this spot under a bar? Read a little inside, clear of the handles. */
async function isCovered(stage: Locator, r: NRect): Promise<boolean> {
  return stage.evaluate((c: HTMLCanvasElement, r) => {
    const at = (fx: number, fy: number) =>
      c
        .getContext("2d")!
        .getImageData(
          Math.round((r.x + r.w * fx) * c.width),
          Math.round((r.y + r.h * fy) * c.height),
          1,
          1,
        ).data;
    return [
      [0.15, 0.3],
      [0.5, 0.5],
      [0.85, 0.7],
    ].every(([x, y]) => {
      const p = at(x, y);
      return p[0] + p[1] + p[2] < 12;
    });
  }, r);
}

test("undo reverses each kind of edit, one at a time", async ({ page }) => {
  await openPdf(page, [A4]);
  const stage = el(page, "stage");
  const undo = el(page, "undo-btn");
  const { header, name1, control, manual } = DISPLACED_RECTS;
  await expect(undo).toBeDisabled();

  await dragBox(page, stage, header);
  await dragBox(page, stage, name1);
  expect(await isCovered(stage, header)).toBe(true);
  expect(await isCovered(stage, name1)).toBe(true);

  // Move the second box. Undo puts it back where it was; both boxes remain.
  await move(page, stage, name1, 0, manual.y - name1.y);
  expect(await isCovered(stage, name1)).toBe(false);
  await undo.click();
  await expect(el(page, "editor-hint")).toHaveText("Undid moving a box.");
  expect(await isCovered(stage, name1)).toBe(true);
  expect(await isCovered(stage, header)).toBe(true);

  // Resize from the bottom-right corner, down to the control row.
  await dragBox(page, stage, { ...centre(name1), w: 0, h: 0 }); // select it
  await dragBox(page, stage, {
    x: name1.x + name1.w,
    y: name1.y + name1.h,
    w: 0.1,
    h: control.y + control.h - name1.y - name1.h,
  });
  expect(await isCovered(stage, control)).toBe(true);
  await undo.click();
  await expect(el(page, "editor-hint")).toHaveText("Undid resizing a box.");
  expect(await isCovered(stage, control)).toBe(false);
  expect(await isCovered(stage, name1)).toBe(true);

  // Delete, then clear.
  await dragBox(page, stage, { ...centre(name1), w: 0, h: 0 });
  await stage.press("Delete");
  expect(await isCovered(stage, name1)).toBe(false);
  await undo.click();
  await expect(el(page, "editor-hint")).toHaveText("Undid deleting a box.");
  expect(await isCovered(stage, name1)).toBe(true);
  await el(page, "clear-btn").click();
  await expect(el(page, "apply-btn")).toBeDisabled();
  await undo.click();
  await expect(el(page, "apply-btn")).toBeEnabled();
  expect(await isCovered(stage, header)).toBe(true);
  expect(await isCovered(stage, name1)).toBe(true);

  // The clicks that only selected a box left nothing behind: what remains is
  // the two boxes being drawn.
  await undo.click();
  await expect(el(page, "editor-hint")).toHaveText("Undid drawing a box.");
  await undo.click();
  await expect(undo).toBeDisabled();
  await expect(el(page, "apply-btn")).toBeDisabled();
});

test("holding an arrow key is one step to undo", async ({ page }) => {
  await openPdf(page, [A4]);
  const stage = el(page, "stage");
  await dragBox(page, stage, DISPLACED_RECTS.name1);
  for (let i = 0; i < 12; i++) await stage.press("ArrowDown");
  expect(await isCovered(stage, DISPLACED_RECTS.name1)).toBe(false);
  await el(page, "undo-btn").click();
  expect(await isCovered(stage, DISPLACED_RECTS.name1)).toBe(true);
  await expect(el(page, "undo-btn")).toBeEnabled();
});

test("one undo takes back a bulk copy and nothing else", async ({ page }) => {
  await openPdf(page);
  const stage = el(page, "stage");
  const undo = el(page, "undo-btn");
  const row = page.locator('[data-el="find-list"] li');

  await el(page, "find-input").fill(DISPLACED.name);
  await el(page, "find-btn").click();
  await expect(row).toContainText("3 boxes");
  await goTo(page, 2, "Page 2 of 3");
  await dragBox(page, stage, DISPLACED_RECTS.manual);
  await goTo(page, 1, "Page 1 of 3");
  await dragBox(page, stage, DISPLACED_RECTS.header);

  await el(page, "apply-all-btn").click();
  await expect(el(page, "editor-hint")).toContainText(
    "Copied 2 boxes to 2 other pages.",
  );
  await expect(badge(page, 2)).toHaveText("4");
  await expect(badge(page, 3)).toHaveText("3");

  // A second press has nothing to do, says so, and leaves nothing to undo.
  await el(page, "apply-all-btn").click();
  await expect(el(page, "editor-hint")).toContainText("nothing was added");

  await undo.click();
  await expect(el(page, "editor-hint")).toHaveText(
    "Undid copying 2 boxes to 2 pages.",
  );
  await expect(badge(page, 1)).toHaveText("2");
  await expect(badge(page, 2)).toHaveText("2");
  await expect(badge(page, 3)).toHaveText("1");
  await expect(row).toContainText("3 boxes");
  await expect(el(page, "widget-title")).toHaveText("Page 1 of 3");

  // The matches on the other pages are still matches: their group removes them.
  await row.locator(".find-x").click();
  await expect(badge(page, 1)).toHaveText("1");
  await expect(badge(page, 2)).toHaveText("1");
  await expect(badge(page, 3)).toHaveCount(0);

  // Undoing that brings the group and its row back.
  await undo.click();
  await expect(row).toContainText("3 boxes");
  await expect(badge(page, 3)).toHaveText("1");

  // The next step back happened on page 1, and the one before it on page 2.
  await undo.click();
  await expect(badge(page, 1)).toHaveText("1");
  await undo.click();
  await expect(el(page, "widget-title")).toHaveText("Page 2 of 3");
  await expect(badge(page, 2)).toHaveText("1");
});

test("one undo takes back a bulk copy between images", async ({ page }) => {
  await openImages(page, [
    [800, 1000],
    [400, 500],
    [800, 1000],
  ]);
  const stage = el(page, "stage");
  await goTo(page, 2, "Image 2 of 3");
  await dragBox(page, stage, CONTROL_RECT);
  await goTo(page, 1, "Image 1 of 3");
  await dragBox(page, stage, SECRET_RECT);

  // Same shape at another resolution lands in the same place: no warning.
  await expect(el(page, "copy-note")).toHaveText(
    "Copies the box on this image to the 2 other images.",
  );
  await el(page, "apply-all-btn").click();
  await expect(badge(page, 2)).toHaveText("2");
  await expect(badge(page, 3)).toHaveText("1");
  await el(page, "apply-all-btn").click();
  await expect(el(page, "editor-hint")).toContainText("nothing was added");
  await el(page, "undo-btn").click();
  await expect(badge(page, 1)).toHaveText("1");
  await expect(badge(page, 2)).toHaveText("1");
  await expect(badge(page, 3)).toHaveCount(0);

  await goTo(page, 2, "Image 2 of 3");
  expect(await isCovered(stage, CONTROL_RECT)).toBe(true);
  expect(await isCovered(stage, SECRET_RECT)).toBe(false);
});

test("the copy note says how many boxes, where to, and which pages differ", async ({
  page,
}) => {
  await openPdf(page, [A4, [842, 595], A4]);
  const stage = el(page, "stage");
  const note = el(page, "copy-note");
  await expect(note).toBeHidden();

  await dragBox(page, stage, DISPLACED_RECTS.header);
  await expect(note).toHaveText(
    "Copies the box on this page to the 2 other pages. Page 2 is a different size or shape, so check where the boxes land.",
  );
  await expect(el(page, "apply-all-btn")).toHaveAccessibleDescription(
    /^Copies the box on this page/,
  );

  // The last box drawn is selected, and the command isn't limited to it.
  await dragBox(page, stage, DISPLACED_RECTS.name1);
  await expect(note).toContainText(
    "Copies both boxes on this page, not just the selected one, to the 2 other pages.",
  );
  await el(page, "apply-all-btn").click();
  await expect(el(page, "editor-hint")).toContainText(
    "Page 2 is a different size or shape",
  );
});

test("a portrait and a landscape photo are flagged before copying", async ({
  page,
}) => {
  await openImages(page, [
    [800, 1000],
    [1000, 800],
  ]);
  await dragBox(page, el(page, "stage"), SECRET_RECT);
  await expect(el(page, "copy-note")).toHaveText(
    "Copies the box on this image to the other image. Image 2 is a different shape, so check where the boxes land.",
  );
});

test("a second finger can't leave a half-made box behind", async ({ page }) => {
  await openPdf(page, [A4]);
  const stage = el(page, "stage");
  // Synthetic pointers: a real mouse can't be in two places.
  await stage.evaluate((c: HTMLCanvasElement) => {
    c.scrollIntoView({ block: "center" });
    c.setPointerCapture = () => {};
    const b = c.getBoundingClientRect();
    const fire = (type: string, id: number, x: number, y: number) =>
      c.dispatchEvent(
        new PointerEvent(type, {
          pointerId: id,
          clientX: b.left + b.width * x,
          clientY: b.top + b.height * y,
          bubbles: true,
        }),
      );
    // Drawn up and to the left, so an unfinished box has a negative size.
    fire("pointerdown", 1, 0.6, 0.4);
    fire("pointermove", 1, 0.3, 0.2);
    fire("pointerdown", 2, 0.8, 0.8);
    fire("pointermove", 2, 0.9, 0.9);
    fire("pointerup", 2, 0.9, 0.9);
    fire("pointermove", 1, 0.2, 0.1);
    fire("pointerup", 1, 0.2, 0.1);
  });
  await expect(el(page, "editor-hint")).toContainText("1 area");
  expect(await isCovered(stage, { x: 0.2, y: 0.1, w: 0.4, h: 0.3 })).toBe(true);
});
