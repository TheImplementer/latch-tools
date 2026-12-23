// What every converter page has to do, whatever formats it handles. A page's
// spec calls describeConverter() with its own files and names, then adds the
// tests only it needs.

import { expect, test, type Download, type Page } from "@playwright/test";
import sharp from "sharp";
import { downloadBytes, watchOrigins } from "./helpers";

export interface ConverterCase {
  path: string;
  /** A good 96 × 64 input (see twoTone), and the name it is saved under. */
  file: { name: string; mimeType: string; buffer: () => Promise<Buffer> };
  saves: string;
  /** What sharp calls the output format. */
  format: "jpeg" | "png" | "webp" | "avif";
  zipName: string;
  /** Extension for made-up inputs, with the dot. */
  ext: string;
  outExt: string;
  /** The quality the slider starts at, where there is one. */
  quality?: number;
  /** Code this page needs, by a piece of its file name, that must load late. */
  codec?: string;
}

/** 96 × 64, left half red, right half blue: the same picture as plainHeic(). */
export const twoTone = () =>
  sharp({
    create: { width: 96, height: 64, channels: 3, background: "#1e3cc8" },
  }).composite([
    {
      input: {
        create: { width: 48, height: 64, channels: 3, background: "#c82828" },
      },
      left: 0,
      top: 0,
    },
  ]);

export async function openConverter(page: Page, path: string) {
  await page.goto(path);
}

export async function save(page: Page, button: string): Promise<Download> {
  const downloading = page.waitForEvent("download");
  await page.locator(button).click();
  return downloading;
}

/** Hold every conversion until release() is called, whatever the codec. */
export async function holdDecoding(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as { __release: () => void };
    const gate = new Promise<void>((resolve) => (w.__release = resolve));
    const bitmap = window.createImageBitmap.bind(window) as (
      ...a: unknown[]
    ) => Promise<ImageBitmap>;
    window.createImageBitmap = (async (...a: unknown[]) => {
      await gate;
      return bitmap(...a);
    }) as typeof window.createImageBitmap;
    const RealWorker = window.Worker;
    window.Worker = class extends RealWorker {
      postMessage(...a: unknown[]) {
        void gate.then(() =>
          (super.postMessage as (...x: unknown[]) => void)(...a),
        );
      }
    } as typeof Worker;
  });
  return () =>
    page.evaluate(() =>
      (window as unknown as { __release: () => void }).__release(),
    );
}

export async function zipNames(bytes: Uint8Array): Promise<string[]> {
  const { default: JSZip } = await import("jszip");
  return Object.keys((await JSZip.loadAsync(bytes)).files);
}

export function describeConverter(c: ConverterCase) {
  const input = async (name = c.file.name) => ({
    name,
    mimeType: c.file.mimeType,
    buffer: await c.file.buffer(),
  });
  const choose = async (page: Page, ...names: string[]) =>
    page
      .locator("#file-input")
      .setInputFiles(
        await Promise.all((names.length ? names : [c.file.name]).map(input)),
      );

  test.describe(c.path, () => {
    test("converts one file, and loads its heavy code only then", async ({
      page,
      baseURL,
    }) => {
      const origins = watchOrigins(page, baseURL!);
      const urls: string[] = [];
      page.on("request", (r) => urls.push(r.url()));
      const loaded = (part: string) => urls.some((u) => u.includes(part));

      await openConverter(page, c.path);
      await page.waitForLoadState("networkidle");
      expect(loaded("jszip")).toBe(false);
      if (c.codec) expect(loaded(c.codec)).toBe(false);

      await choose(page);
      await expect(page.locator("#filelist .file-name")).toHaveText(
        c.file.name,
      );
      await expect(page.locator("#filelist .file-sub")).toHaveText(
        /\d (B|KB)$/,
      );
      if (c.codec) expect(loaded(c.codec)).toBe(false);

      await page.locator("#convert-btn").click();
      await expect(page.locator("#state-done")).toBeVisible();
      if (c.codec) expect(loaded(c.codec)).toBe(true);
      // Before and after sizes.
      await expect(page.locator("#done-sub")).toContainText(
        /\d (B|KB) → [\d.]+ (B|KB)/,
      );
      await expect(page.locator("#results-list .file-name")).toHaveText(
        c.saves,
      );

      const download = await save(page, "#download-all-btn");
      expect(download.suggestedFilename()).toBe(c.saves);
      const out = Buffer.from(await downloadBytes(download));
      const meta = await sharp(out).metadata();
      expect(meta.format).toBe(c.format === "avif" ? "heif" : c.format);
      expect([meta.width, meta.height]).toEqual([96, 64]);
      // The same picture, the right way round.
      const { data, info } = await sharp(out)
        .removeAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
      const at = (x: number) => {
        const i = (32 * info.width + x) * info.channels;
        return [data[i], data[i + 1], data[i + 2]];
      };
      expect(at(16)[0]).toBeGreaterThan(at(16)[2] + 80);
      expect(at(80)[2]).toBeGreaterThan(at(80)[0] + 80);
      expect(loaded("jszip")).toBe(false);

      // Nothing leaves the site, and no address mentions the file.
      origins.assertNoneOffOrigin();
      const stem = c.file.name.replace(/\.[^.]+$/, "");
      expect(urls.filter((u) => u.includes(stem))).toEqual([]);
    });

    test("saves a batch one by one or as a ZIP", async ({ page }) => {
      await openConverter(page, c.path);
      await choose(page, `one${c.ext}`, `two${c.ext}`);
      await page.locator("#convert-btn").click();
      const rows = page.locator("#results-list .filerow");
      await expect(rows).toHaveCount(2);

      const downloading = page.waitForEvent("download");
      await rows.nth(1).getByRole("button").click();
      expect((await downloading).suggestedFilename()).toBe(`two${c.outExt}`);

      const zip = await save(page, "#download-all-btn");
      expect(zip.suggestedFilename()).toBe(c.zipName);
      expect(await zipNames(await downloadBytes(zip))).toEqual([
        `one${c.outExt}`,
        `two${c.outExt}`,
      ]);
    });

    if (c.quality !== undefined) {
      test("starts at its own quality and keeps a changed one", async ({
        page,
      }) => {
        await openConverter(page, c.path);
        await choose(page);
        const slider = page.locator("#quality-slider");
        const shown = page.locator("#quality-val");
        await expect(slider).toHaveValue(String(c.quality));
        await expect(shown).toContainText(String(c.quality));

        await slider.fill("45");
        await expect(shown).toContainText("45");
        await page.locator("#convert-btn").click();
        await expect(page.locator("#state-done")).toBeVisible();
        const download = await save(page, "#download-all-btn");
        const low = (await downloadBytes(download)).length;

        // The setting survives "Convert another", and the label still says so.
        await page.locator("#convert-another-btn").click();
        await choose(page);
        await expect(slider).toHaveValue("45");
        await expect(shown).toContainText("45");

        await slider.fill(String(c.quality));
        await page.locator("#convert-btn").click();
        await expect(page.locator("#state-done")).toBeVisible();
        const again = await save(page, "#download-all-btn");
        expect((await downloadBytes(again)).length).toBeGreaterThan(low);
      });
    }

    test("cancel goes back to the start", async ({ page }) => {
      const release = await holdDecoding(page);
      await openConverter(page, c.path);
      await choose(page, `one${c.ext}`, `two${c.ext}`);
      await page.locator("#convert-btn").click();
      await expect(page.locator("#state-processing")).toBeVisible();
      await expect(page.locator("#proc-status")).toContainText(`one${c.ext}`);

      await page.locator("#cancel-btn").click();
      await expect(page.locator("#state-drop")).toBeVisible();
      await release();
      await expect(page.locator("#state-drop")).toBeVisible();
      await expect(page.locator("#results-list .filerow")).toHaveCount(0);
    });

    test("refuses the wrong type and a damaged file", async ({ page }) => {
      await openConverter(page, c.path);
      await page.locator("#file-input").setInputFiles({
        name: "notes.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("not an image"),
      });
      await expect(page.locator("#err-title")).toHaveText(
        "Unsupported file type",
      );
      await expect(page.locator("#state-selected")).toBeHidden();
      await page.locator("#try-another-btn").click();
      await expect(page.locator("#state-drop")).toBeVisible();

      // One bad file in a batch: take it out and the other still converts.
      await page.locator("#file-input").setInputFiles([
        {
          name: `broken${c.ext}`,
          mimeType: c.file.mimeType,
          buffer: Buffer.from("not an image"),
        },
        await input(`good${c.ext}`),
      ]);
      await page.locator("#convert-btn").click();
      await expect(page.locator("#err-title")).toContainText(`broken${c.ext}`);
      await page.locator("#remove-continue-btn").click();
      await expect(page.locator("#filelist .file-name")).toHaveText(
        `good${c.ext}`,
      );
      await page.locator("#convert-btn").click();
      await expect(page.locator("#results-list .file-name")).toHaveText(
        `good${c.outExt}`,
      );
    });

    test("the same file can be chosen again after a reset", async ({
      page,
    }) => {
      await openConverter(page, c.path);
      for (let round = 0; round < 2; round++) {
        await choose(page);
        await page.locator("#convert-btn").click();
        await expect(page.locator("#state-done")).toBeVisible();
        await page.locator("#convert-another-btn").click();
        await expect(page.locator("#state-drop")).toBeVisible();
        await expect(page.locator("#file-input")).toHaveValue("");
      }
    });

    test("works from the keyboard from start to finish", async ({ page }) => {
      await openConverter(page, c.path);
      const chooser = page.waitForEvent("filechooser");
      await page.locator("#browse-btn").focus();
      await page.keyboard.press("Enter");
      await (await chooser).setFiles([await input()]);
      await page.locator("#convert-btn").focus();
      await page.keyboard.press("Enter");
      await expect(page.locator("#state-done")).toBeVisible();
      const downloading = page.waitForEvent("download");
      await page.locator("#download-all-btn").focus();
      await page.keyboard.press("Enter");
      expect((await downloading).suggestedFilename()).toBe(c.saves);
    });
  });
}
