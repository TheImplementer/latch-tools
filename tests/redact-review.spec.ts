// Before and after the copy of a PDF: what the review says about each page,
// what is lost, going back for a replacement, and checking the result.

import { expect, test, type Page } from "@playwright/test";
import {
  DISPLACED_RECTS,
  FIND,
  SECRET,
  SECRET_RECT,
  countTextItems,
  encryptWithQpdf,
  extractPageImages,
  isEncryptedFile,
  makeDisplacedPdf,
  makeEncryptedPdf,
  makeFindPdf,
  makeTestPng,
} from "./fixtures";
import {
  createCopy,
  downloadBytes,
  dragBox,
  inset,
  openTool,
  sampleRect,
} from "./helpers";

const A4: [number, number] = [595, 842];
const el = (page: Page, name: string) => page.locator(`[data-el="${name}"]`);
const panel = (page: Page, name: string) =>
  page.locator(`[data-panel="${name}"]`);
/** A group in the review, by the start of its heading. */
const group = (page: Page, title: RegExp) =>
  page.locator(".review-group", {
    has: page.getByRole("heading", { level: 3, name: title }),
  });
const pagesIn = (page: Page, title: RegExp) =>
  group(page, title).locator("button").allTextContents();

async function choose(page: Page, bytes: Uint8Array, name = "letters.pdf") {
  await el(page, "file-input").setInputFiles({
    name,
    mimeType: "application/pdf",
    buffer: Buffer.from(bytes),
  });
}
async function open(page: Page, bytes: Uint8Array) {
  await openTool(page, "/redact-pdf/");
  await choose(page, bytes);
  await expect(panel(page, "editor")).toBeVisible();
}
async function download(page: Page) {
  const [d] = await Promise.all([
    page.waitForEvent("download"),
    el(page, "download-btn").click(),
  ]);
  return { name: d.suggestedFilename(), bytes: await downloadBytes(d) };
}
/** The width in pixels of a JPEG. */
const widthOf = (page: Page, jpeg: Uint8Array) =>
  page.evaluate(async (b) => {
    const bmp = await createImageBitmap(new Blob([Uint8Array.from(b)]));
    return bmp.width;
  }, Array.from(jpeg));

test("the review tells marked, unmarked and unreadable pages apart, and leads back to them", async ({
  page,
}) => {
  // Page 4 is a picture of text, as a scan is.
  await open(page, await makeFindPdf());
  await el(page, "find-input").fill(FIND.name);
  await el(page, "find-btn").click();
  await expect(page.locator('[data-el="find-list"] li')).toHaveCount(1);
  await expect(el(page, "apply-btn")).toHaveText("Create redacted PDF");
  await el(page, "apply-btn").click();

  await expect(panel(page, "review")).toBeVisible();
  await expect(el(page, "review-title")).toBeFocused();
  await expect(el(page, "review-title")).toBeInViewport();
  expect(await pagesIn(page, /^3 pages with boxes$/)).toEqual(["1", "2", "3"]);
  expect(await pagesIn(page, /^1 page without boxes$/)).toEqual(["4"]);
  expect(await pagesIn(page, /^1 page the search couldn't read$/)).toEqual([
    "4",
  ]);
  await expect(group(page, /not fully searched/)).toHaveCount(0);
  await expect(el(page, "review-search")).toBeHidden();
  // A box on a page doesn't make the page finished.
  await expect(panel(page, "review")).not.toContainText(
    /\b(safe|reviewed|checked|complete|done)\b/i,
  );

  // To the scan, to cover it by hand. It is still a page search can't read.
  await group(page, /couldn't read/).getByRole("button").click();
  await expect(panel(page, "editor")).toBeVisible();
  await expect(el(page, "widget-title")).toHaveText("Page 4 of 4");
  await dragBox(page, el(page, "stage"), DISPLACED_RECTS.name1);
  await el(page, "apply-btn").click();
  expect(await pagesIn(page, /^4 pages with boxes$/)).toHaveLength(4);
  await expect(group(page, /without boxes/)).toHaveCount(0);
  expect(await pagesIn(page, /couldn't read/)).toEqual(["4"]);

  // Back without choosing a page: the same page, the same button.
  await el(page, "review-back").click();
  await expect(el(page, "widget-title")).toHaveText("Page 4 of 4");
  await expect(el(page, "apply-btn")).toBeFocused();
});

test("the review names a search that stopped early, until it has been finished", async ({
  page,
}) => {
  await open(page, await makeFindPdf());
  await el(page, "find-input").fill(FIND.name);
  // Start and stop in one go: the search finishes the page it is on.
  await el(page, "find-btn").evaluate((b: HTMLElement) => {
    b.click();
    b.click();
  });
  await expect(el(page, "find-status")).toContainText("stopped after page 1");
  await el(page, "apply-btn").click();
  const missed = group(page, /^3 pages not fully searched$/);
  await expect(missed).toContainText(`“${FIND.name}” stopped before them`);
  expect(await pagesIn(page, /not fully searched/)).toEqual(["2", "3", "4"]);
  // It never got as far as the scan, so it can't say anything about it.
  await expect(group(page, /couldn't read/)).toHaveCount(0);

  // A different search all the way through doesn't make good on the first.
  await el(page, "review-back").click();
  await el(page, "find-input").fill("");
  await page.locator('[data-find-kind="email"]').check();
  await el(page, "find-btn").click();
  await expect(page.locator('[data-el="find-list"] li')).toHaveCount(2);
  await el(page, "apply-btn").click();
  await expect(missed).toBeVisible();

  await el(page, "review-back").click();
  await el(page, "find-input").fill(FIND.name);
  await el(page, "find-btn").click();
  await expect(el(page, "find-status")).toContainText("on 3 pages");
  await el(page, "apply-btn").click();
  await expect(panel(page, "review")).toBeVisible();
  await expect(group(page, /not fully searched/)).toHaveCount(0);
});

test("the review says when nothing was searched, and Create makes the copy", async ({
  page,
}) => {
  await open(page, await makeDisplacedPdf([A4, A4, A4]));
  await dragBox(page, el(page, "stage"), DISPLACED_RECTS.name1);
  await el(page, "apply-btn").click();
  await expect(el(page, "review-search")).toBeVisible();
  await expect(el(page, "review-cost")).toContainText(
    "can't be selected, searched or read by a screen reader",
  );
  await expect(el(page, "review-cost")).toContainText("may be larger");
  await expect(el(page, "review-cost")).not.toContainText("password");
  await el(page, "review-create").click();
  await expect(panel(page, "done")).toBeVisible();
});

test("a one-page document skips the review, and both qualities do what they say", async ({
  page,
}) => {
  await open(page, await makeDisplacedPdf([A4]));
  await expect(el(page, "cost-note")).toContainText("can't be selected");
  await dragBox(page, el(page, "stage"), DISPLACED_RECTS.name1);
  const quality = page.getByLabel("Quality");
  await expect(quality.locator("option")).toHaveText([
    "Standard, for screen and email (150 DPI)",
    "High, for printing (300 DPI)",
  ]);
  const widths: number[] = [];
  for (const q of ["standard", "high"]) {
    await quality.selectOption(q);
    await el(page, "apply-btn").click();
    await expect(panel(page, "done")).toBeVisible();
    const [jpeg] = await extractPageImages((await download(page)).bytes);
    widths.push(await widthOf(page, jpeg));
    expect(
      (await sampleRect(page, jpeg, "image/jpeg", inset(DISPLACED_RECTS.name1)))
        .max,
    ).toBeLessThan(24);
    await el(page, "keep-editing-btn").click();
    await expect(panel(page, "editor")).toBeVisible();
  }
  expect(widths).toEqual([Math.round((595 * 150) / 72), Math.round((595 * 300) / 72)]);
});

for (const [what, make, where] of [
  ["one-page", async () => makeEncryptedPdf("open sesame"), "cost-note"],
  [
    "longer",
    async () =>
      encryptWithQpdf(await makeDisplacedPdf([A4, A4]), {
        user: "open sesame",
        owner: "owner",
      }),
    "review-cost",
  ],
] as const) {
  test(`a locked ${what} document is told its copy has no password`, async ({
    page,
  }) => {
    await openTool(page, "/redact-pdf/");
    await choose(page, await make());
    await expect(panel(page, "password")).toBeVisible();
    await el(page, "pw-input").fill("open sesame");
    await page.getByRole("button", { name: "Unlock" }).click();
    await expect(panel(page, "editor")).toBeVisible();
    await dragBox(page, el(page, "stage"), SECRET_RECT);
    if (where === "review-cost") await el(page, "apply-btn").click();
    await expect(el(page, where)).toContainText(
      "needs a password to open, but the copy won't",
    );
    if (where === "review-cost") await el(page, "review-create").click();
    else await el(page, "apply-btn").click();
    await expect(panel(page, "done")).toBeVisible();
    expect(await isEncryptedFile((await download(page)).bytes)).toBe(false);
  });
}

test("the copy can be paged through, taken back and replaced", async ({
  page,
}) => {
  await open(page, await makeDisplacedPdf([A4, A4, A4]));
  await dragBox(page, el(page, "stage"), DISPLACED_RECTS.name1);
  await createCopy(page);
  await expect(panel(page, "done")).toBeVisible();
  await expect(el(page, "done-old")).toBeHidden();
  const first = await download(page);
  expect(first.name).toBe("letters-redacted.pdf");

  // Page 2 of the file itself, where something was missed.
  await panel(page, "done").getByRole("button", { name: "Next" }).click();
  const shown = page.getByRole("img", { name: "Page 2 of your redacted PDF" });
  await expect(shown).toBeVisible();
  await expect(page.locator("figcaption")).toHaveText("Page 2 of 3");
  expect((await shown.boundingBox())!.height).toBeGreaterThan(420);
  const redAt = (r: { x: number; y: number; w: number; h: number }) =>
    shown.evaluate((c: HTMLCanvasElement, r) => {
      const d = c
        .getContext("2d")!
        .getImageData(r.x * c.width, r.y * c.height, r.w * c.width, r.h * c.height).data;
      let n = 0;
      for (let i = 0; i < d.length; i += 4)
        if (d[i] > 150 && d[i + 1] < 110 && d[i + 2] < 110) n++;
      return n;
    }, r);
  expect(await redAt(DISPLACED_RECTS.name2)).toBeGreaterThan(50);

  await el(page, "keep-editing-btn").click();
  await expect(panel(page, "editor")).toBeVisible();
  await expect(el(page, "widget-title")).toHaveText("Page 2 of 3");
  await expect(page.locator('[data-thumb="0"] .strip-badge')).toHaveText("1");

  // The copy is gone from the page, not only out of sight.
  let downloads = 0;
  page.on("download", () => downloads++);
  await el(page, "download-btn").evaluate((b: HTMLElement) => b.click());
  await expect(page.locator('[data-el="done-preview"] *')).toHaveCount(0);

  await dragBox(page, el(page, "stage"), DISPLACED_RECTS.name2);
  // Nor does stopping the replacement bring it back.
  await page.evaluate(() => {
    for (const n of ["apply-btn", "review-create", "cancel"])
      document.querySelector<HTMLElement>(`[data-el="${n}"]`)!.click();
  });
  await expect(el(page, "editor-hint")).toContainText("Stopped.");
  await el(page, "download-btn").evaluate((b: HTMLElement) => b.click());
  await page.waitForTimeout(200);
  expect(downloads).toBe(0);

  await createCopy(page);
  await expect(panel(page, "done")).toBeVisible();
  await expect(el(page, "done-old")).toContainText("replaces the copy");
  const second = await download(page);
  expect(second.name).toBe("letters-redacted (2).pdf");
  const images = await extractPageImages(second.bytes);
  for (const [i, r] of [
    [0, DISPLACED_RECTS.name1],
    [1, DISPLACED_RECTS.name2],
  ] as const)
    expect(
      (await sampleRect(page, images[i], "image/jpeg", inset(r))).max,
    ).toBeLessThan(24);
});

test("an image can be taken back and replaced too", async ({ page }) => {
  await openTool(page, "/redact-image/");
  await el(page, "file-input").setInputFiles({
    name: "photo.png",
    mimeType: "image/png",
    buffer: Buffer.from(makeTestPng()),
  });
  await expect(panel(page, "editor")).toBeVisible();
  const left = { ...SECRET_RECT, w: 0.2 };
  const right = { ...SECRET_RECT, x: 0.4, w: 0.2 };
  await dragBox(page, el(page, "stage"), left);
  await el(page, "apply-btn").click();
  await expect(panel(page, "done")).toBeVisible();
  const first = await download(page);

  await el(page, "keep-editing-btn").click();
  await expect(panel(page, "editor")).toBeVisible();
  let downloads = 0;
  page.on("download", () => downloads++);
  await el(page, "download-btn").evaluate((b: HTMLElement) => b.click());
  await dragBox(page, el(page, "stage"), right);
  await page.waitForTimeout(200);
  expect(downloads).toBe(0);
  await el(page, "apply-btn").click();
  await expect(panel(page, "done")).toBeVisible();
  await expect(el(page, "done-old")).toBeVisible();
  const second = await download(page);
  expect(second.name).toBe(first.name.replace(".png", " (2).png"));
  for (const r of [left, right])
    expect(
      (await sampleRect(page, second.bytes, "image/png", inset(r))).max,
    ).toBeLessThan(8);
});

test("the checker opens beside the copy, and tells a drawn box from a real one", async ({
  page,
}) => {
  await open(page, await makeDisplacedPdf([A4, A4]));
  await dragBox(page, el(page, "stage"), DISPLACED_RECTS.name1);
  await createCopy(page);
  await expect(panel(page, "done")).toBeVisible();
  const { name, bytes } = await download(page);
  expect(await countTextItems(bytes)).toEqual([0, 0]);

  await expect(el(page, "check-name")).toHaveText(name);
  const [checker] = await Promise.all([
    page.waitForEvent("popup"),
    panel(page, "done")
      .getByRole("link", { name: "PDF redaction checker" })
      .click(),
  ]);
  await checker.locator('[data-ready="true"]').first().waitFor({ state: "attached" });
  // Nothing about the file goes with it.
  expect(new URL(checker.url()).pathname).toBe("/check-pdf-redaction/");
  expect(new URL(checker.url()).search + new URL(checker.url()).hash).toBe("");
  // And the finished copy is still there behind it.
  await expect(panel(page, "done")).toBeVisible();

  const check = async (b: Uint8Array) => {
    await choose(checker, b, name);
    await expect(panel(checker, "options")).toBeVisible();
    await el(checker, "apply-btn").click();
    await expect(panel(checker, "done")).toBeVisible({ timeout: 60_000 });
  };
  await check(bytes);
  await expect(el(checker, "report")).not.toHaveAttribute(
    "data-verdict",
    "leak",
  );
  await el(checker, "another-btn").click();

  const { PDFDocument, rgb } = await import("pdf-lib");
  const doc = await PDFDocument.create();
  const p = doc.addPage(A4);
  p.drawText(`Account ${SECRET} closed`, { x: 60, y: 700, size: 12 });
  p.drawRectangle({ x: 55, y: 695, width: 300, height: 20, color: rgb(0, 0, 0) });
  await check(await doc.save());
  await expect(el(checker, "report")).toHaveAttribute("data-verdict", "leak");
});
