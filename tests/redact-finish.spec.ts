// The end of a PDF redaction: what the result says, where the page and focus
// end up, and getting back to work after a stop or a reset.

import { expect, test, type Page } from "@playwright/test";
import {
  DISPLACED,
  DISPLACED_RECTS,
  countTextItems,
  extractPageImages,
  extractText,
  makeDisplacedPdf,
} from "./fixtures";
import { downloadBytes, dragBox, inset, openTool, sampleRect } from "./helpers";

const A4: [number, number] = [595, 842];
const el = (page: Page, name: string) => page.locator(`[data-el="${name}"]`);
const panel = (page: Page, name: string) =>
  page.locator(`[data-panel="${name}"]`);

async function choose(page: Page, pages = 2, name = "letters.pdf") {
  await el(page, "file-input").setInputFiles({
    name,
    mimeType: "application/pdf",
    buffer: Buffer.from(await makeDisplacedPdf(Array(pages).fill(A4))),
  });
  await expect(panel(page, "editor")).toBeVisible();
}
async function goTo(page: Page, n: number, of: number) {
  await page.locator(`[data-thumb="${n - 1}"]`).click();
  await expect(el(page, "widget-title")).toHaveText(`Page ${n} of ${of}`);
}
async function download(page: Page) {
  const [d] = await Promise.all([
    page.waitForEvent("download"),
    el(page, "download-btn").click(),
  ]);
  return { name: d.suggestedFilename(), bytes: await downloadBytes(d) };
}

for (const viewport of [
  { width: 1366, height: 850 },
  { width: 390, height: 844 },
]) {
  test(`the result is on screen and has focus at ${viewport.width}px`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await openTool(page, "/redact-bank-statement/");
    await choose(page, 3);
    // A long Find panel is what used to leave the result above the window.
    await el(page, "find-input").fill(DISPLACED.name);
    await el(page, "find-btn").click();
    await expect(page.locator('[data-el="find-list"] li')).toHaveCount(1);
    // On a phone the bar with the button is fixed over the bottom of a long
    // page. Read to its end, then press.
    await el(page, "copy-note").scrollIntoViewIfNeeded();
    await el(page, "apply-btn").click();
    await expect(panel(page, "done")).toBeVisible();

    await expect(el(page, "done-title")).toBeFocused();
    await expect(el(page, "done-title")).toBeInViewport({ ratio: 1 });
    await expect(el(page, "download-btn")).toBeInViewport({ ratio: 1 });
    // Not merely in the window, but clear of the sticky header.
    const gap = await page.evaluate(() => {
      const header = document.querySelector(".hdr")!.getBoundingClientRect();
      const title = document
        .querySelector('[data-el="done-title"]')!
        .getBoundingClientRect();
      return title.top - header.bottom;
    });
    expect(gap).toBeGreaterThanOrEqual(0);
  });
}

test("the result counts marked pages, names the file and previews a marked page", async ({
  page,
}) => {
  await openTool(page, "/redact-pdf/");
  await choose(page);
  await expect(el(page, "apply-label")).toHaveText("Create redacted PDF");
  await goTo(page, 2, 2);
  await dragBox(page, el(page, "stage"), DISPLACED_RECTS.manual);
  await el(page, "apply-btn").click();
  await expect(panel(page, "done")).toBeVisible();

  await expect(el(page, "done-sub")).toContainText("1 box on 1 of 2 pages");
  await expect(el(page, "done-sub")).toContainText("original is unchanged");
  await expect(page.locator("figcaption")).toHaveText(
    "Page 2 of 2, the first one with a box",
  );
  // The preview is that page: only page 2 has a bar here.
  const preview = page.locator('[data-el="done-preview"] img');
  await expect(preview).toHaveAttribute("alt", "Page 2 of your redacted PDF");
  const src = await preview.getAttribute("src");
  const shown = await page.evaluate(async (u) => {
    const b = new Uint8Array(await (await fetch(u!)).arrayBuffer());
    return Array.from(b);
  }, src);
  const bar = await sampleRect(
    page,
    Uint8Array.from(shown),
    "image/jpeg",
    inset(DISPLACED_RECTS.manual),
  );
  expect(bar.max).toBeLessThan(24);

  // Creating it isn't downloading it, and downloading isn't a promise that it
  // was saved.
  await expect(el(page, "download-label")).toHaveText("Download redacted PDF");
  await expect(el(page, "done-status")).toBeEmpty();
  const first = await download(page);
  expect(first.name).toBe("letters-redacted.pdf");
  const kb = (first.bytes.length / 1024).toFixed(1);
  await expect(el(page, "done-file")).toHaveText(
    `letters-redacted.pdf · ${kb} KB`,
  );
  await expect(el(page, "done-status")).toContainText(
    "Download started: letters-redacted.pdf",
  );
  await expect(panel(page, "done")).not.toContainText(/saved|downloaded/i);
  await expect(el(page, "download-label")).toHaveText("Download again");
  const second = await download(page);
  expect(second.name).toBe(first.name);
  expect(second.bytes).toEqual(first.bytes);
});

test("Do another restores the page's heading and takes the same file", async ({
  page,
}) => {
  await openTool(page, "/redact-bank-statement/");
  await expect(el(page, "widget-title")).toHaveText("Redact your statement");
  await choose(page);
  await dragBox(page, el(page, "stage"), DISPLACED_RECTS.name1);
  await el(page, "apply-btn").click();
  await expect(panel(page, "done")).toBeVisible();
  await download(page);

  await el(page, "another-btn").click();
  await expect(panel(page, "drop")).toBeVisible();
  await expect(el(page, "widget-title")).toHaveText("Redact your statement");
  await expect(el(page, "browse-btn")).toBeFocused();

  await choose(page);
  await expect(el(page, "apply-btn")).toBeDisabled();
  await expect(el(page, "undo-btn")).toBeDisabled();
  await expect(page.locator(".strip-badge")).toHaveCount(0);
  await dragBox(page, el(page, "stage"), DISPLACED_RECTS.name1);
  await el(page, "apply-btn").click();
  await expect(panel(page, "done")).toBeVisible();
  // The last job's "Download again" is not this file's.
  await expect(el(page, "download-label")).toHaveText("Download redacted PDF");
  await expect(el(page, "done-status")).toBeEmpty();
});

test("a stopped export keeps the boxes and the page, and can be run again", async ({
  page,
}) => {
  await openTool(page, "/redact-pdf/");
  await choose(page, 8);
  const { manual } = DISPLACED_RECTS;
  await goTo(page, 2, 8);
  await dragBox(page, el(page, "stage"), manual);
  await goTo(page, 5, 8);
  await dragBox(page, el(page, "stage"), manual);

  // Press Stop as soon as it can be pressed, from inside the page, so the
  // export can't finish first.
  await page.evaluate(() => {
    const at = (n: string) =>
      document.querySelector<HTMLElement>(`[data-el="${n}"]`)!;
    at("apply-btn").click();
    at("cancel").click();
  });
  await expect(el(page, "editor-hint")).toHaveText(
    "Stopped. Nothing was exported, and your boxes are still here.",
  );
  await expect(panel(page, "editor")).toBeVisible();
  await expect(el(page, "apply-btn")).toBeFocused();
  await expect(el(page, "widget-title")).toHaveText("Page 5 of 8");
  await expect(page.locator('[data-thumb="1"] .strip-badge')).toHaveText("1");
  await expect(page.locator('[data-thumb="4"] .strip-badge')).toHaveText("1");

  await el(page, "apply-btn").click();
  await expect(panel(page, "done")).toBeVisible();
  await expect(el(page, "done-sub")).toContainText("2 boxes on 2 of 8 pages");
  const { bytes } = await download(page);
  expect((await extractText(bytes)).join("")).not.toContain(DISPLACED.manual);
  expect(await countTextItems(bytes)).toEqual(Array(8).fill(0));
  const images = await extractPageImages(bytes);
  for (const i of [1, 4]) {
    const bar = await sampleRect(page, images[i], "image/jpeg", inset(manual));
    expect(bar.max, `page ${i + 1}`).toBeLessThan(24);
  }
});
