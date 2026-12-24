// The check a finished copy goes through before it is offered for download.
//
// The copies that fail are real PDFs. They are put in the place of the one the
// export made, and the check reads them like any other.

import { expect, test, type Page } from "@playwright/test";
import {
  DISPLACED_RECTS,
  countTextItems,
  makeDisplacedPdf,
  makeDownloadsPdf,
  makeFormPdf,
  makeTestPng,
  makeTextPdf,
} from "./fixtures";
import { createCopy, downloadBytes, dragBox, openTool } from "./helpers";

const A4: [number, number] = [595, 842];
const el = (page: Page, name: string) => page.locator(`[data-el="${name}"]`);
const panel = (page: Page, name: string) =>
  page.locator(`[data-panel="${name}"]`);

async function open(page: Page, pages: number) {
  await openTool(page, "/redact-pdf/");
  await el(page, "file-input").setInputFiles({
    name: "letters.pdf",
    mimeType: "application/pdf",
    buffer: Buffer.from(await makeDisplacedPdf(Array(pages).fill(A4))),
  });
  await expect(panel(page, "editor")).toBeVisible();
  await dragBox(page, el(page, "stage"), DISPLACED_RECTS.name1);
}
/** Make the next export come out as this file, or as it is with null. */
async function exportAs(page: Page, bytes: Uint8Array | null) {
  await page.evaluate(
    (b64) => {
      const w = window as unknown as { RealBlob?: typeof Blob };
      const Real = (w.RealBlob ??= window.Blob);
      window.Blob = b64
        ? class extends Real {
            constructor(parts?: BlobPart[], options?: BlobPropertyBag) {
              super(
                options?.type === "application/pdf"
                  ? [Uint8Array.from(atob(b64!), (c) => c.charCodeAt(0))]
                  : parts,
                options,
              );
            }
          }
        : Real;
    },
    bytes && Buffer.from(bytes).toString("base64"),
  );
}
async function download(page: Page) {
  const [d] = await Promise.all([
    page.waitForEvent("download"),
    el(page, "download-btn").click(),
  ]);
  return downloadBytes(d);
}
/** Pages with one picture on them, and whatever else `add` puts there. */
async function pictures(
  pages: number,
  add?: (
    page: import("pdf-lib").PDFPage,
    n: number,
    lib: typeof import("pdf-lib"),
  ) => void | Promise<void>,
) {
  const lib = await import("pdf-lib");
  const doc = await lib.PDFDocument.create();
  const png = await doc.embedPng(makeTestPng(200, 280));
  for (let n = 1; n <= pages; n++) {
    const p = doc.addPage(A4);
    p.drawImage(png, { x: 0, y: 0, width: A4[0], height: A4[1] });
    await add?.(p, n, lib);
  }
  return doc.save();
}

for (const n of [1, 3]) {
  test(`a copy of ${n} page${n > 1 ? "s" : ""} passes, and what is claimed is what was checked`, async ({
    page,
  }) => {
    await open(page, n);
    await createCopy(page);
    await expect(panel(page, "done")).toBeVisible();
    await expect(el(page, "done-check")).toHaveText(
      `We opened the copy again: it has ${n > 1 ? "3 pages, and none has" : "1 page, with no"} text that can be selected or searched.`,
    );
    await expect(el(page, "done-title")).toHaveText(
      "Your redacted PDF is ready",
    );
    await expect(page.locator(".result-badge")).toBeVisible();
    await expect(panel(page, "done")).not.toContainText(
      /\b(safe|secure|private|verified|everything)\b/i,
    );
    expect(await countTextItems(await download(page))).toEqual(
      Array(n).fill(0),
    );
  });
}

const HIDDEN = 3; // text that is there but not drawn
for (const [what, make, says] of [
  ["text on every page", () => makeTextPdf(3), "page 1 still has text in it"],
  [
    "invisible text on its last page",
    () =>
      pictures(3, async (p, n, lib) => {
        if (n < 3) return;
        p.pushOperators(lib.setTextRenderingMode(HIDDEN));
        p.drawText("Jane Example", { x: 50, y: 50, size: 12 });
      }),
    "page 3 still has text in it",
  ],
  ["a page missing", () => pictures(2), "it has 2 pages instead of 3"],
  ["a page too many", () => pictures(4), "it has 4 pages instead of 3"],
] as const) {
  test(`a copy with ${what} fails and can't be downloaded`, async ({
    page,
  }) => {
    await open(page, 3);
    await exportAs(page, await make());
    let downloads = 0;
    page.on("download", () => downloads++);
    await createCopy(page);
    await expect(panel(page, "editor")).toBeVisible();
    await expect(el(page, "editor-hint")).toContainText(says);
    await expect(el(page, "editor-hint")).toContainText("can't download it");
    await expect(el(page, "editor-hint")).toContainText(
      "Create the copy again",
    );
    await expect(el(page, "editor-hint")).toBeInViewport({ ratio: 1 });
    await expect(el(page, "apply-btn")).toBeFocused();
    await expect(page.locator('[data-thumb="0"] .strip-badge')).toHaveText("1");
    await el(page, "download-btn").evaluate((b: HTMLElement) => b.click());
    await page.waitForTimeout(200);
    expect(downloads).toBe(0);

    // A good one can follow it.
    await exportAs(page, null);
    await createCopy(page);
    await expect(panel(page, "done")).toBeVisible();
    await expect(el(page, "done-check")).toContainText("none has text");
    expect(await countTextItems(await download(page))).toEqual([0, 0, 0]);
  });
}

/** A copy that can't be vouched for, which still can be downloaded. */
async function expectUnchecked(page: Page, why: RegExp) {
  await expect(panel(page, "done")).toBeVisible();
  await expect(el(page, "done-check")).toContainText(why);
  await expect(el(page, "done-check")).toContainText("use the checker below");
  await expect(el(page, "done-title")).toContainText("not checked");
  await expect(page.locator(".result-badge")).toBeHidden();
  // Nor may the rest of the panel vouch for it.
  await expect(panel(page, "done")).not.toContainText(
    /isn't in this copy|none has text|with no text/,
  );
  expect((await download(page)).length).toBeGreaterThan(0);
  await el(page, "keep-editing-btn").click();
  await expect(page.locator('[data-thumb="0"] .strip-badge')).toHaveText("1");
}

for (const [what, make] of [
  ["is damaged", async () => Buffer.from("%PDF-1.7 and then nothing")],
  // No text comes back from any of these, for a reason other than there
  // being none to find.
  [
    "has a page that comes out empty",
    () =>
      pictures(3, (p, n, lib) => {
        if (n === 2)
          p.node.set(lib.PDFName.of("Contents"), p.doc.context.obj([]));
      }),
  ],
  [
    "has a page whose instructions don't unpack",
    () =>
      pictures(3, (p, n, lib) => {
        if (n !== 2) return;
        const stream = p.doc.context.stream("not compressed at all", {
          Filter: "FlateDecode",
        });
        p.node.set(lib.PDFName.of("Contents"), p.doc.context.register(stream));
      }),
  ],
  [
    "has a note on a page",
    () =>
      pictures(3, (p, n) => {
        if (n < 3) return;
        const note = p.doc.context.obj({
          Type: "Annot",
          Subtype: "Text",
          Rect: [20, 20, 40, 40],
        });
        p.node.addAnnot(p.doc.context.register(note));
      }),
  ],
  [
    "has something else drawn on a page",
    () =>
      pictures(3, (p, n) => {
        if (n === 3) p.drawRectangle({ x: 9, y: 9, width: 90, height: 9 });
      }),
  ],
] as const) {
  test(`a copy that ${what} isn't passed, but is offered`, async ({ page }) => {
    await open(page, 3);
    await exportAs(page, await make());
    await createCopy(page);
    await expectUnchecked(page, /couldn't check/);
  });
}

test("text that needs a lost download is still found", async ({ page }) => {
  await open(page, 4);
  await page.context().route("**/{cmaps,standard_fonts}/**", (r) => r.abort());
  await exportAs(page, await makeDownloadsPdf());
  await createCopy(page);
  await expect(el(page, "editor-hint")).toContainText("page 1 still has text");
});

test("a filled form field is text", async ({ page }) => {
  await open(page, 2);
  await exportAs(page, await makeFormPdf());
  await createCopy(page);
  await expect(el(page, "editor-hint")).toContainText("still has text in it");
});

for (const from of ["above", "below"]) {
  test(`on a phone, a failed check is on the screen with the button, coming from ${from}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await open(page, 2);
    await exportAs(page, await makeTextPdf(2));
    if (from === "above") await page.evaluate(() => scrollTo(0, 0));
    else await el(page, "quality").scrollIntoViewIfNeeded();
    // Without Playwright scrolling anything to press it.
    await page.evaluate(() => {
      for (const n of ["apply-btn", "review-create"])
        document.querySelector<HTMLElement>(`[data-el="${n}"]`)!.click();
    });
    await expect(el(page, "editor-hint")).toContainText("still has text in it");
    // On the screen, and not behind the header or the button.
    await expect
      .poll(() =>
        page.evaluate(() => {
          const box = (s: string) =>
            document.querySelector(s)!.getBoundingClientRect();
          const hint = box('[data-el="editor-hint"]');
          return (
            hint.top >= box(".hdr").bottom &&
            hint.bottom <= box(".redact-actions").top &&
            box('[data-el="apply-btn"]').bottom <= innerHeight
          );
        }),
      )
      .toBe(true);
    // It doesn't look like one of the tips that are usually there.
    await expect(el(page, "editor-hint")).toHaveClass(/is-alert/);
    await dragBox(page, el(page, "stage"), DISPLACED_RECTS.manual);
    await expect(el(page, "editor-hint")).not.toHaveClass(/is-alert/);
  });
}

test("a reader that stops answering can be skipped, and the copy isn't passed", async ({
  page,
}) => {
  await open(page, 3);
  // The worker the check would start never says a word.
  await page.evaluate(() => {
    window.Worker = class extends EventTarget {
      postMessage() {}
      terminate() {}
    } as unknown as typeof Worker;
  });
  await createCopy(page);
  await expect(el(page, "proc-title")).toHaveText("Checking the copy");
  await expect(el(page, "cancel-note")).toContainText("Your copy is finished");
  await page.getByRole("button", { name: "Skip the check" }).click();
  await expectUnchecked(page, /You skipped the check/);

  // Stop means stop again the next time round.
  await page.evaluate(() => {
    for (const n of ["apply-btn", "review-create"])
      document.querySelector<HTMLElement>(`[data-el="${n}"]`)!.click();
  });
  await expect(el(page, "cancel")).toHaveText("Stop");
  await expect(el(page, "cancel-note")).toContainText("Nothing is exported");
});
