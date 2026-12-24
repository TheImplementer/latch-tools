// Driving /sign-pdf/ the way a person does, for the specs that need it.

import { expect, type Page } from "@playwright/test";
import { downloadBytes, openTool, type NRect } from "./helpers";

export async function openSigner(
  page: Page,
  bytes: Uint8Array,
  name = "contract.pdf",
) {
  await openTool(page, "/sign-pdf/");
  await page.locator('[data-el="file-input"]').setInputFiles({
    name,
    mimeType: "application/pdf",
    buffer: Buffer.from(bytes),
  });
  await expect(page.locator('[data-panel="editor"]')).toBeVisible();
}

export const dialog = (page: Page) => page.locator('[data-el="sig-dialog"]');
export const items = (page: Page) => page.locator("[data-sign-item]");

export async function openCreator(page: Page) {
  await page.locator('[data-el="create-btn"]').click();
  await expect(dialog(page)).toBeVisible();
}
export async function chooseMethod(page: Page, label: "Draw" | "Type" | "Image") {
  await page.locator(".sg-seg label", { hasText: label }).click();
}
export async function useSignature(page: Page) {
  const use = page.locator('[data-el="sig-use"]');
  await expect(use).toBeEnabled();
  await use.click();
  await expect(dialog(page)).toBeHidden();
}

export async function createByUpload(page: Page, png: Uint8Array) {
  await openCreator(page);
  await chooseMethod(page, "Image");
  await page.locator('[data-el="upload-input"]').setInputFiles({
    name: "signature.png",
    mimeType: "image/png",
    buffer: Buffer.from(png),
  });
  await useSignature(page);
}

/** A rising stroke across the pad, with real pointer events. */
export async function createByDrawing(page: Page) {
  await openCreator(page);
  const pad = page.locator('[data-el="pad"]');
  const box = (await pad.boundingBox())!;
  const at = (fx: number, fy: number) =>
    [box.x + box.width * fx, box.y + box.height * fy] as const;
  await page.mouse.move(...at(0.15, 0.75));
  await page.mouse.down();
  await page.mouse.move(...at(0.35, 0.55));
  await page.mouse.move(...at(0.6, 0.38));
  await page.mouse.move(...at(0.85, 0.2));
  await page.mouse.up();
  await useSignature(page);
}

/** An item's rectangle as the editor holds it: normalised, top-left origin. */
export async function itemRect(page: Page, index = 0): Promise<NRect> {
  return items(page)
    .nth(index)
    .evaluate((el) => {
      const s = (el as HTMLElement).style;
      return {
        x: parseFloat(s.left) / 100,
        y: parseFloat(s.top) / 100,
        w: parseFloat(s.width) / 100,
        h: parseFloat(s.height) / 100,
      };
    });
}

/**
 * Drag an item so its centre lands at `c` (normalised page coordinates).
 *
 * The target is worked out from the page canvas itself, not from the overlay
 * the editor places over it, so a mismatch between the two would show up as a
 * signature that does not end up where the test aimed.
 */
export async function dragItemTo(
  page: Page,
  index: number,
  c: { x: number; y: number },
) {
  const pts = await page.evaluate(
    ({ index, c }) => {
      const stage = document.querySelector(
        '[data-el="stage"]',
      ) as HTMLCanvasElement;
      stage.scrollIntoView({ block: "center" });
      const b = stage.getBoundingClientRect();
      const ar = stage.width / stage.height;
      let cw = b.width;
      let ch = b.height;
      let ox = 0;
      let oy = 0;
      if (b.width / b.height > ar) {
        cw = b.height * ar;
        ox = (b.width - cw) / 2;
      } else {
        ch = b.width / ar;
        oy = (b.height - ch) / 2;
      }
      const item = document.querySelectorAll("[data-sign-item]")[
        index
      ] as HTMLElement;
      const r = item.getBoundingClientRect();
      return {
        from: { x: r.left + r.width / 2, y: r.top + r.height / 2 },
        to: { x: b.left + ox + cw * c.x, y: b.top + oy + ch * c.y },
      };
    },
    { index, c },
  );
  await page.mouse.move(pts.from.x, pts.from.y);
  await page.mouse.down();
  // WebKit wants the drag to look like one before it reports pointermove.
  await page.mouse.move(
    (pts.from.x + pts.to.x) / 2,
    (pts.from.y + pts.to.y) / 2,
  );
  await page.mouse.move(pts.to.x, pts.to.y);
  await page.mouse.up();
}

export async function signAndDownload(page: Page) {
  await page.locator('[data-el="apply-btn"]').click();
  await expect(page.locator('[data-panel="done"]')).toBeVisible();
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.locator('[data-el="download-btn"]').click(),
  ]);
  return {
    bytes: await downloadBytes(download),
    filename: download.suggestedFilename(),
  };
}
