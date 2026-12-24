// Long documents, and pages with more pixels than a browser can hold.

import { expect, test, type Page } from "@playwright/test";
import {
  DISPLACED_RECTS,
  extractPageImages,
  makeDisplacedPdf,
  pageSizes,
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

async function choose(page: Page, sizes: [number, number][]) {
  await el(page, "file-input").setInputFiles({
    name: "plans.pdf",
    mimeType: "application/pdf",
    buffer: Buffer.from(await makeDisplacedPdf(sizes)),
  });
  await expect(panel(page, "editor")).toBeVisible();
}

test("a long document can be worked on before its previews are drawn, nearest first", async ({
  page,
}) => {
  await openTool(page, "/redact-pdf/");
  // Note the order the pictures arrive in, and jump ahead at the first chance.
  await page.evaluate(() => {
    const order: number[] = [];
    Object.assign(window, { order });
    new MutationObserver((changes) => {
      for (const c of changes)
        for (const n of c.addedNodes)
          if (n instanceof HTMLImageElement) {
            order.push(Number(n.closest<HTMLElement>("[data-thumb]")?.dataset.thumb));
            if (order.length === 2)
              document.querySelector<HTMLElement>('[data-thumb="70"]')!.click();
          }
    }).observe(document.querySelector('[data-el="filmstrip"]')!, {
      childList: true,
      subtree: true,
    });
  });
  const order = () =>
    page.evaluate(() => (window as unknown as { order: number[] }).order);
  await choose(page, Array(80).fill(A4));
  await expect(el(page, "widget-title")).toHaveText("Page 71 of 80");
  expect((await order()).length, "drawn before it could be used").toBeLessThan(80);
  await dragBox(page, el(page, "stage"), DISPLACED_RECTS.name2);
  await expect(page.locator('[data-thumb="70"] .strip-badge')).toHaveText("1");

  await expect(page.locator(".strip-item img")).toHaveCount(80);
  const drawn = await order();
  expect(new Set(drawn).size).toBe(80);
  expect(drawn.indexOf(70)).toBeLessThan(6);
  expect(drawn.indexOf(70)).toBeLessThan(drawn.indexOf(30));
});

test("starting over stops drawing previews for the old document", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await openTool(page, "/redact-pdf/");
  await choose(page, Array(60).fill(A4));
  await page.getByRole("button", { name: "Start over" }).click();
  await expect(panel(page, "drop")).toBeVisible();
  await choose(page, [A4, A4, A4]);
  await expect(page.locator(".strip-item")).toHaveCount(3);
  await expect(page.locator(".strip-item img")).toHaveCount(3);
  await page.waitForTimeout(400);
  await expect(page.locator(".strip-item")).toHaveCount(3);
  await expect(el(page, "lost")).toBeHidden();
  expect(errors).toEqual([]);
});

test("a page too large for the browser is made smaller, and says so first", async ({
  page,
}) => {
  await openTool(page, "/redact-pdf/");
  // The largest page PDF allows, and a strip longer than a canvas can be.
  const sizes: [number, number][] = [A4, [14400, 14400], [300, 14400]];
  await choose(page, sizes);
  await page.locator('[data-thumb="1"]').click();
  await expect(el(page, "widget-title")).toHaveText("Page 2 of 3");
  await dragBox(page, el(page, "stage"), DISPLACED_RECTS.name2);
  await el(page, "apply-btn").click();
  await expect(el(page, "review-cost")).toContainText(
    "Pages 2 and 3 are very large, so they will be made at as little as 31 DPI",
  );
  await el(page, "review-create").click();
  await expect(panel(page, "done")).toBeVisible({ timeout: 60_000 });
  const [d] = await Promise.all([
    page.waitForEvent("download"),
    el(page, "download-btn").click(),
  ]);
  const bytes = await downloadBytes(d);
  // Same paper, fewer pixels.
  expect((await pageSizes(bytes)).map((s) => Object.values(s).map(Math.round))).toEqual(sizes);
  const images = await extractPageImages(bytes);
  const pixels = await Promise.all(
    images.map((b) =>
      page.evaluate(async (a) => {
        const bmp = await createImageBitmap(new Blob([Uint8Array.from(a)]));
        return [bmp.width, bmp.height];
      }, Array.from(b)),
    ),
  );
  expect(pixels[0]).toEqual([1240, 1754]);
  expect(pixels[1][0] * pixels[1][1]).toBeLessThanOrEqual(40_000_000);
  expect(pixels[2][1]).toBeLessThanOrEqual(16384);
  const { name2, control } = DISPLACED_RECTS;
  expect(
    (await sampleRect(page, images[1], "image/jpeg", inset(name2))).max,
  ).toBeLessThan(24);
  // The rest of it is there, and not a blank sheet.
  expect(
    (await sampleRect(page, images[1], "image/jpeg", control)).mean,
  ).toBeGreaterThan(200);
  expect(
    (await sampleRect(page, images[1], "image/jpeg", control)).min,
  ).toBeLessThan(100);
});

test("a one-page plan says it beside the quality, as the choice changes", async ({
  page,
}) => {
  await openTool(page, "/redact-pdf/");
  const A1: [number, number] = [1684, 2384];
  await choose(page, [A1]);
  await expect(el(page, "cost-note")).not.toContainText("very large");
  await el(page, "quality").selectOption("high");
  await expect(el(page, "cost-note")).toContainText(
    /This page is very large, so it will be made at 2\d\d DPI/,
  );
});

test("running out of memory during the copy keeps the boxes", async ({
  page,
}) => {
  await openTool(page, "/redact-pdf/");
  await choose(page, [A4, A4]);
  await dragBox(page, el(page, "stage"), DISPLACED_RECTS.name1);
  await expect(page.locator(".strip-item img")).toHaveCount(2);
  // What a browser does when it can't find the memory: no error, but a canvas
  // that can't be drawn on.
  await page.evaluate(() => {
    const real = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (
      this: HTMLCanvasElement,
      ...args: unknown[]
    ) {
      // Only a page at full size is too much for it.
      return this.width * this.height < 2_000_000
        ? real.apply(this, args as never)
        : null;
    } as never;
  });
  await createCopy(page);
  await expect(panel(page, "editor")).toBeVisible();
  await expect(el(page, "editor-hint")).toContainText("nothing was exported");
  await expect(el(page, "editor-hint")).toContainText("short of memory");
  await expect(page.locator('[data-thumb="0"] .strip-badge')).toHaveText("1");
});
