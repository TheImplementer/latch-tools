// Redacting a PDF when a download is lost after the page has loaded.
//
// pdf.js fetches character maps, symbol fonts, picture decoders and colour
// profiles as a page needs them, and quietly leaves out whatever needed one it
// can't get. Here that would mean a name missing from the screen, so nobody
// marks it, or a search that reports nothing found for text it never received.

import { expect, test, type Page } from "@playwright/test";
import {
  DOWNLOADS,
  extractPageImages,
  makeDownloadsPdf,
} from "./fixtures";
import {
  createCopy,
  downloadBytes,
  dragBox,
  openTool,
  sampleRect,
  type NRect,
} from "./helpers";

const el = (page: Page, name: string) => page.locator(`[data-el="${name}"]`);
const panel = (page: Page, name: string) =>
  page.locator(`[data-panel="${name}"]`);
const BOX = { x: 0.1, y: 0.8, w: 0.3, h: 0.05 };

async function open(page: Page, plain = 0) {
  await el(page, "file-input").setInputFiles({
    name: "report.pdf",
    mimeType: "application/pdf",
    buffer: Buffer.from(await makeDownloadsPdf(plain)),
  });
  await expect(panel(page, "editor")).toBeVisible();
}
async function goTo(page: Page, n: number, of = 4) {
  await page.locator(`[data-thumb="${n - 1}"]`).click();
  await expect(el(page, "widget-title")).toHaveText(`Page ${n} of ${of}`);
}
/** How light the stage is there, 0 to 255. */
const onStage = (page: Page, r: NRect) =>
  el(page, "stage").evaluate((c: HTMLCanvasElement, r) => {
    const { data } = c
      .getContext("2d")!
      .getImageData(r.x * c.width, r.y * c.height, r.w * c.width, r.h * c.height);
    let sum = 0;
    for (let i = 0; i < data.length; i += 4)
      sum += (data[i] + data[i + 1] + data[i + 2]) / 3;
    return sum / (data.length / 4);
  }, r);
async function download(page: Page) {
  const [d] = await Promise.all([
    page.waitForEvent("download"),
    el(page, "download-btn").click(),
  ]);
  return extractPageImages(await downloadBytes(d));
}
async function expectStopped(page: Page) {
  await expect(el(page, "lost")).toBeVisible();
  await expect(el(page, "lost")).toContainText("may not be showing");
  await expect(el(page, "apply-btn")).toBeDisabled();
  await expect(el(page, "find-btn")).toBeDisabled();
}

for (const [i, { what, part, at }] of DOWNLOADS.slice(0, 3).entries()) {
  test(`without ${what} nothing can be searched or exported, and trying again shows the whole page`, async ({
    page,
  }) => {
    await openTool(page, "/redact-pdf/");
    let blocked = 0;
    await page.context().route(part, (r) => {
      blocked++;
      return r.abort();
    });
    await open(page);
    await expectStopped(page);
    expect(blocked).toBeGreaterThan(0);

    // Marks can still be made, and they're kept.
    await goTo(page, i + 1);
    const before = await onStage(page, at);
    await dragBox(page, el(page, "stage"), BOX);
    await expect(page.locator(".strip-badge")).toHaveCount(1);
    await expectStopped(page);
    // Enter in the search field goes round the button.
    await el(page, "find-input").fill("ANNUAL");
    await el(page, "find-input").press("Enter");
    await expect(el(page, "find-status")).toBeHidden();

    // Still no connection.
    await el(page, "load-again").click();
    await expect(el(page, "lost")).toContainText("still didn't download");
    await expect(el(page, "apply-btn")).toBeDisabled();

    await page.context().unroute(part);
    await el(page, "load-again").click();
    await expect(el(page, "lost")).toBeHidden();
    await expect(el(page, "editor-hint")).toContainText(
      "Look through every page again",
    );
    await expect(el(page, "widget-title")).toHaveText(`Page ${i + 1} of 4`);
    await expect(page.locator(".strip-badge")).toHaveCount(1);
    const after = await onStage(page, at);
    expect(before - after).toBeGreaterThan(3);

    // What was on the screen is what is in the file.
    await createCopy(page);
    await expect(panel(page, "done")).toBeVisible();
    const images = await download(page);
    const out = await sampleRect(page, images[i], "image/jpeg", at);
    expect(Math.abs(out.mean - after)).toBeLessThan(4);
    const bar = { x: 0.12, y: 0.81, w: 0.2, h: 0.03 };
    expect(
      (await sampleRect(page, images[i], "image/jpeg", bar)).max,
    ).toBeLessThan(24);
  });
}

test("without a colour profile the file isn't opened, and the reload puts it right", async ({
  page,
}) => {
  // The one thing pdf.js wants before it has looked at any page.
  await openTool(page, "/redact-pdf/");
  await page.context().route(DOWNLOADS[3].part, (r) => r.abort());
  await el(page, "file-input").setInputFiles({
    name: "report.pdf",
    mimeType: "application/pdf",
    buffer: Buffer.from(await makeDownloadsPdf()),
  });
  await expect(el(page, "err-title")).toHaveText(
    "Part of this tool didn't load",
  );
  await page.context().unroute(DOWNLOADS[3].part);
  await Promise.all([
    page.waitForEvent("load"),
    page.locator('[data-panel="error"] button:visible').click(),
  ]);
  await page
    .locator('[data-ready="true"]')
    .first()
    .waitFor({ state: "attached" });
  await open(page);
  await expect(page.locator(".strip-item img")).toHaveCount(4);
  await expect(el(page, "lost")).toBeHidden();
  await expect(el(page, "find-btn")).toBeEnabled();
});

test("a search that meets the loss says so, and never that there was nothing", async ({
  page,
}) => {
  await openTool(page, "/redact-pdf/");
  await page.context().route("**/cmaps/**", (r) => r.abort());
  // The search is under way before the strip's pictures get to that page.
  await page.evaluate(() => {
    const editor = document.querySelector<HTMLElement>('[data-panel="editor"]')!;
    new MutationObserver((_, watch) => {
      if (editor.hidden) return;
      watch.disconnect();
      document.querySelector<HTMLInputElement>("#find-input")!.value = "ANNUAL";
      document.querySelector<HTMLElement>('[data-el="find-btn"]')!.click();
    }).observe(editor, { attributes: true });
  });
  await open(page, 6);
  await expect(el(page, "find-status")).toContainText(
    "stopped after page 6, because part of this tool didn't download",
  );
  await expect(el(page, "find-status")).not.toContainText(/didn't find|nothing/i);
  await expectStopped(page);

  await page.context().unroute("**/cmaps/**");
  await el(page, "load-again").click();
  await expect(el(page, "lost")).toBeHidden();
  await el(page, "find-btn").click();
  await expect(el(page, "find-status")).toContainText("Blacked out 1 match");
  await expect(page.locator('[data-thumb="6"] .strip-badge')).toHaveText("1");
});

test("an export that meets the loss writes nothing and keeps the boxes", async ({
  page,
}) => {
  await openTool(page, "/redact-pdf/");
  // Held back until the export asks, so nothing notices it before that.
  let hold = true;
  await page.context().route("**/cmaps/**", async (r) => {
    while (hold) await new Promise((done) => setTimeout(done, 20));
    await r.abort();
  });
  await open(page, 6);
  await dragBox(page, el(page, "stage"), BOX);
  let downloads = 0;
  page.on("download", () => downloads++);
  await createCopy(page);
  hold = false;
  await expect(panel(page, "editor")).toBeVisible();
  await expect(el(page, "editor-hint")).toContainText("nothing was exported");
  await expect(el(page, "load-again")).toBeFocused();
  await expectStopped(page);
  await expect(page.locator('[data-thumb="0"] .strip-badge')).toHaveText("1");
  await el(page, "download-btn").evaluate((b: HTMLElement) => b.click());
  await page.waitForTimeout(200);
  expect(downloads).toBe(0);

  await page.context().unroute("**/cmaps/**");
  await el(page, "load-again").click();
  await expect(el(page, "lost")).toBeHidden();
  await createCopy(page);
  await expect(panel(page, "done")).toBeVisible();
  const images = await download(page);
  const text = await sampleRect(page, images[6], "image/jpeg", DOWNLOADS[0].at);
  expect(text.min).toBeLessThan(100);
});
