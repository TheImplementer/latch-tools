// What every converter page has to do, whatever formats it handles. A page's
// spec calls describeConverter() with its own files and names, then adds the
// tests only it needs.

import { expect, test, type Download, type Page } from "@playwright/test";
import sharp from "sharp";
import { downloadBytes, openTool, watchOrigins } from "./helpers";

export interface ConverterCase {
  path: string;
  /** A good 96 × 64 input (see twoTone), and the name it is saved under. */
  file: { name: string; mimeType: string; buffer: () => Promise<Buffer> };
  saves: string;
  /** What sharp calls the output format. */
  format: "jpeg" | "png" | "webp" | "avif";
  /**
   * For output sharp can't open: check it is what the page says, and give back
   * the same picture in a format sharp can. `format` then describes that one.
   */
  read?: (saved: Buffer) => Promise<Buffer>;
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
  await openTool(page, path);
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
    // The SVG pages read the file as text and draw it through an <img>.
    const text = Blob.prototype.text;
    Blob.prototype.text = async function () {
      await gate;
      return text.call(this);
    };
    // The JPEG XL decoder runs on the page itself, once it has the file's bytes.
    const bytes = Blob.prototype.arrayBuffer;
    Blob.prototype.arrayBuffer = async function () {
      await gate;
      return bytes.call(this);
    };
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

/**
 * Drop files on the zone. They are built inside the page, because a
 * DataTransfer only holds File objects from its own realm. `size` makes a file
 * of that many zero bytes instead, for the limits.
 */
export async function dropFiles(
  page: Page,
  files: {
    name: string;
    type?: string;
    bytes?: Buffer;
    size?: number;
    modified?: number;
  }[],
) {
  const data = await page.evaluateHandle(
    (list) => {
      const dt = new DataTransfer();
      for (const f of list) {
        const bytes = f.b64
          ? Uint8Array.from(atob(f.b64), (ch) => ch.charCodeAt(0))
          : new Uint8Array(f.size ?? 4);
        dt.items.add(
          new File([bytes], f.name, { type: f.type, lastModified: f.modified }),
        );
      }
      return dt;
    },
    files.map(({ bytes, ...f }) => ({
      type: "",
      modified: 1_700_000_000_000,
      ...f,
      b64: bytes?.toString("base64"),
    })),
  );
  await page.locator("#dropzone").dispatchEvent("drop", { dataTransfer: data });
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
      const saved = Buffer.from(await downloadBytes(download));
      const out = c.read ? await c.read(saved) : saved;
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
      await expect(page.locator("#save-note")).toHaveText(
        `Download started: ${c.zipName}`,
      );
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

    test("cancel stops the job and leaves nothing behind", async ({ page }) => {
      const release = await holdDecoding(page);
      await openConverter(page, c.path);
      await choose(page, `one${c.ext}`, `two${c.ext}`);
      await page.locator("#convert-btn").click();
      await expect(page.locator("#state-processing")).toBeVisible();
      await expect(page.locator("#proc-status")).toContainText(`one${c.ext}`);

      await page.locator("#cancel-btn").click();
      await expect(page.locator("#state-drop")).toBeVisible();

      // A new job starts while the old one is still winding down.
      await choose(page, `three${c.ext}`);
      await page.locator("#convert-btn").click();
      await release();
      await expect(page.locator("#state-done")).toBeVisible();
      await expect(page.locator("#results-list .file-name")).toHaveText(
        `three${c.outExt}`,
      );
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

    // ---- Nothing gets lost -------------------------------------------------

    test("two files that would share a name both survive", async ({ page }) => {
      await openConverter(page, c.path);
      const { buffer } = await input();
      const files = [`Trip${c.ext}`, `trip${c.ext.toUpperCase()}`];
      await dropFiles(
        page,
        files.map((name) => ({ name, bytes: buffer })),
      );
      await page.locator("#convert-btn").click();
      const rows = page.locator("#results-list .filerow");
      const names = [`Trip${c.outExt}`, `trip (2)${c.outExt}`];
      await expect(rows.locator(".file-name")).toHaveText(names);

      for (const [i, name] of names.entries()) {
        const downloading = page.waitForEvent("download");
        await rows.nth(i).getByRole("button").click();
        expect((await downloading).suggestedFilename()).toBe(name);
      }
      const zip = await save(page, "#download-all-btn");
      expect(await zipNames(await downloadBytes(zip))).toEqual(names);
    });

    test("a ZIP that can't be made leaves every result to save", async ({
      page,
    }) => {
      await openConverter(page, c.path);
      await page.route(/jszip/, (r) => r.abort());
      let downloads = 0;
      page.on("download", () => downloads++);

      await choose(page, `one${c.ext}`, `two${c.ext}`);
      await page.locator("#convert-btn").click();
      await expect(page.locator("#state-done")).toBeVisible();
      await page.locator("#download-all-btn").click();
      await expect(page.locator("#save-note")).toContainText(
        "Your converted files are still here",
      );
      expect(downloads).toBe(0);

      const rows = page.locator("#results-list .filerow");
      await expect(rows).toHaveCount(2);
      for (const [i, name] of ["one", "two"].entries()) {
        const downloading = page.waitForEvent("download");
        await rows.nth(i).getByRole("button").click();
        expect((await downloading).suggestedFilename()).toBe(name + c.outExt);
      }

      await expect(page.locator("#save-note")).toHaveText(
        `Download started: two${c.outExt}`,
      );
    });

    if (c.codec) {
      test("a converter that didn't download isn't blamed on the file", async ({
        page,
      }) => {
        const codec = new RegExp(c.codec!);
        await openConverter(page, c.path);
        await page.route(codec, (r) => r.abort());
        await choose(page);
        await page.locator("#convert-btn").click();
        await expect(page.locator("#err-title")).toHaveText(
          "Part of this tool didn't load",
        );
        await expect(page.locator("#err-message")).toContainText(
          "Your file is fine",
        );
        await expect(page.locator("#remove-continue-btn")).toBeHidden();

        // Still cut off: the button leaves the message where it is.
        const failed = page.waitForEvent("requestfailed");
        await page.route("**/*", (r) => r.abort());
        await page.locator("#reload-btn").click();
        await failed;
        await expect(page.locator("#err-title")).toBeVisible();

        await page.unroute("**/*");
        await page.unroute(codec);
        const reloaded = page.waitForEvent("load");
        await page.locator("#reload-btn").click();
        await reloaded;
        await page.locator('[data-ready="true"]').waitFor();
        await expect(page.locator("#state-drop")).toBeVisible();
        await choose(page);
        await page.locator("#convert-btn").click();
        await expect(page.locator("#results-list .file-name")).toHaveText(
          c.saves,
        );
      });
    }

    test("every file left out is counted, with the reason", async ({
      page,
    }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await openConverter(page, c.path);
      const { buffer } = await input();
      const long = (n: number) =>
        `Family holiday in the mountains, summer album ${n}${c.ext}`;
      await dropFiles(page, [
        { name: "notes.txt", type: "text/plain" },
        { name: `huge${c.ext}`, size: 50 * 1024 * 1024 + 1 },
        ...Array.from({ length: 12 }, (_, i) => ({
          name: long(i + 1),
          bytes: buffer,
        })),
        { name: long(3), bytes: buffer },
      ]);

      await expect(page.locator("#widget-title")).toContainText("10 ");
      const names = page.locator("#filelist .file-name");
      await expect(names).toHaveCount(10);
      const note = page.locator("#left-out");
      await expect(note).toContainText("5 of 15 files were left out");
      const reasons = note.locator("li");
      await expect(reasons).toHaveCount(4);
      await expect(reasons.filter({ hasText: "notes.txt" })).toContainText(
        "Not a",
      );
      await expect(reasons.filter({ hasText: `huge${c.ext}` })).toContainText(
        "Over 50 MB",
      );
      await expect(reasons.filter({ hasText: "twice" })).toContainText(long(3));
      const over = reasons.filter({ hasText: "limit of 10" });
      await expect(over).toContainText(long(11));
      await expect(over).toContainText(long(12));
      // Read out too, not only shown.
      await expect(page.locator("#widget-status")).toContainText("5 of 15");

      // The part that tells them apart is on screen, and nothing spills out.
      const box = (await names.nth(9).boundingBox())!;
      const tail = (await names.nth(9).locator("span").last().boundingBox())!;
      expect(tail.width).toBeGreaterThan(40);
      expect(tail.x + tail.width).toBeLessThanOrEqual(box.x + box.width + 1);
      await expect(names.nth(9).locator("span").last()).toContainText(
        `10${c.ext}`,
      );
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth - window.innerWidth,
        ),
      ).toBeLessThanOrEqual(0);
    });

    test("different files with one name are both kept", async ({ page }) => {
      await openConverter(page, c.path);
      const { buffer } = await input();
      await dropFiles(page, [
        { name: `scan${c.ext}`, bytes: buffer, modified: 1_700_000_000_000 },
        { name: `scan${c.ext}`, bytes: buffer, modified: 1_600_000_000_000 },
      ]);
      await expect(page.locator("#filelist .file-name")).toHaveCount(2);
      await expect(page.locator("#left-out")).toBeHidden();
    });

    test("a selection with nothing usable says why", async ({ page }) => {
      await openConverter(page, c.path);
      await dropFiles(page, [{ name: `huge${c.ext}`, size: 52_428_801 }]);
      await expect(page.locator("#err-title")).toHaveText("File too large");
      await expect(page.locator("#err-message")).toContainText("50 MB");
      await expect(page.locator("#remove-continue-btn")).toBeHidden();
    });

    // ---- Names are text, errors appear once --------------------------------

    test("markup in a filename stays text", async ({ page }) => {
      await openConverter(page, c.path);
      const name = `<img src=x onerror=window.__hit=1>${c.ext}`;
      await dropFiles(page, [{ name, bytes: Buffer.from("not an image") }]);
      await expect(page.locator("#filelist .file-name")).toHaveText(name);
      await page.locator("#convert-btn").click();
      await expect(page.locator("#err-title")).toContainText(name);
      await expect(page.locator("#state-error img")).toHaveCount(0);
      expect(
        await page.evaluate(() => (window as { __hit?: number }).__hit),
      ).toBeUndefined();
      // One message, and no "continue" when there is nothing to go on with.
      expect(
        (await page.locator("#state-error").innerText()).split(name),
      ).toHaveLength(2);
      await expect(page.locator("#remove-continue-btn")).toBeHidden();
    });

    // ---- Controls ----------------------------------------------------------

    test("one native button opens the picker, once", async ({ page }) => {
      await openConverter(page, c.path);
      const zone = page.locator("#dropzone");
      expect(await zone.getAttribute("role")).toBeNull();
      expect(await zone.getAttribute("tabindex")).toBeNull();
      await expect(page.locator("#state-drop").getByRole("button")).toHaveCount(
        1,
      );

      await page.evaluate(() => {
        const el = document.querySelector<HTMLInputElement>("#file-input")!;
        const w = window as unknown as { __picks: number };
        w.__picks = 0;
        el.click = () => void w.__picks++;
      });
      const picks = () =>
        page.evaluate(() => (window as unknown as { __picks: number }).__picks);
      const browse = page.locator("#browse-btn");
      await browse.click();
      expect(await picks()).toBe(1);
      await browse.press("Enter");
      expect(await picks()).toBe(2);
      await browse.press("Space");
      expect(await picks()).toBe(3);
      await page.locator("#dz-hint").click();
      expect(await picks()).toBe(4);
    });

    test("the drag prompt goes back after a drop", async ({ page }) => {
      await openConverter(page, c.path);
      const title = page.locator("#dz-title");
      const idle = await title.textContent();
      await page.locator("#dropzone").dispatchEvent("dragover");
      await expect(title).toHaveText(/^Drop to add/);
      const { name, buffer } = await input();
      await dropFiles(page, [{ name, bytes: buffer }]);
      await page.locator("#filelist .filerow").getByRole("button").click();
      await expect(page.locator("#state-drop")).toBeVisible();
      await expect(title).toHaveText(idle!);
      await expect(page.locator("#dropzone")).not.toHaveClass(/is-drag/);
    });

    test("focus and announcements follow the work", async ({ page }) => {
      const release = await holdDecoding(page);
      await openConverter(page, c.path);
      await choose(page, `one${c.ext}`, `two${c.ext}`, `three${c.ext}`);
      await expect(page.locator("#widget-title")).toBeFocused();

      // Removing a row keeps the keyboard in the list.
      const remove = (name: string) =>
        page.getByRole("button", { name: `Remove ${name}${c.ext}` });
      await remove("two").click();
      await expect(remove("three")).toBeFocused();
      await remove("three").click();
      await expect(remove("one")).toBeFocused();

      await page.locator("#convert-btn").click();
      await expect(page.locator("#proc-title")).toBeFocused();
      await expect(
        page.getByRole("progressbar", { name: /Converting your/ }),
      ).toBeVisible();
      await expect(page.locator("#widget-status")).toContainText(
        `1 of 1 · one${c.ext}`,
      );
      await release();
      await expect(page.locator("#done-title")).toBeFocused();
      await page.locator("#convert-another-btn").click();
      await expect(page.locator("#browse-btn")).toBeFocused();

      await dropFiles(page, [{ name: "notes.txt" }]);
      await expect(page.locator("#err-title")).toBeFocused();
      await page.locator("#try-another-btn").click();
      await expect(page.locator("#browse-btn")).toBeFocused();
    });
  });
}
