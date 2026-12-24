// Remove EXIF and Resize image: names, errors, and what they say when part of
// the tool, or one of the photos, lets them down.

import { expect, test, type Page } from "@playwright/test";
import JSZip from "jszip";
import { downloadBytes, dropSized, openTool } from "./helpers";
import { FULL, clearWebp, exifBlock, jpeg, plainJpeg, plainPng } from "./photo-fixtures";

type Made = { name: string; mimeType: string; buffer: Buffer };
const photo = (name: string, buffer: Buffer): Made => ({
  name,
  mimeType: `image/${name.split(".").pop()!.toLowerCase().replace("jpg", "jpeg")}`,
  buffer,
});
const add = (page: Page, ...files: Made[]) => page.locator("#file-input").setInputFiles(files);
const cutOff = (page: Page) => page.context().route(/^https?:/, (r) => r.abort());
const save = async (page: Page) => {
  const [d] = await Promise.all([page.waitForEvent("download"), page.locator("#download-all-btn").click()]);
  return { name: d.suggestedFilename(), bytes: Buffer.from(await downloadBytes(d)) };
};
/** What the bytes are, whatever the name says. */
const typeOf = (b: Buffer) =>
  b.toString("latin1", 1, 4) === "PNG" ? "png" : b.toString("latin1", 8, 12) === "WEBP" ? "webp" : b[0] === 0xff ? "jpg" : "?";

const tools = [
  { path: "/remove-exif/", suffix: "-clean" },
  { path: "/resize-image/", suffix: "-600x750" },
];

for (const { path, suffix } of tools) {
  test(`${path} every photo in a batch keeps a name of its own`, async ({ page }) => {
    await openTool(page, path);
    const one = await plainJpeg();
    // Each of these would overwrite another in the ZIP, or once unpacked on a
    // disk that ignores case.
    await add(page, photo("beach.jpg", one), photo("BEACH.jpg", one), photo("beach.jpeg", one), photo(`beach${suffix} (2).jpg`, one));
    // Same name, different photo, from another folder.
    await add(page, photo("beach.jpg", await jpeg({ exif: exifBlock(FULL) })));
    await expect(page.locator("#filelist .filerow")).toHaveCount(5);
    await page.locator("#convert-btn").click();
    await expect(page.locator("#download-all-label")).toHaveText("Download all (5)");

    const shown = await page.locator("#results-list .file-name").allTextContents();
    const zip = await JSZip.loadAsync((await save(page)).bytes);
    expect(Object.keys(zip.files)).toEqual(shown);
    expect(new Set(shown.map((n) => n.toLowerCase())).size).toBe(5);
    expect(shown[0]).toBe(`beach${suffix}.jpg`);
  });

  test(`${path} the same photo added twice is listed once`, async ({ page }) => {
    await openTool(page, path);
    await page.evaluate((b64) => {
      const raw = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const file = new File([raw], "a.jpg", { type: "image/jpeg", lastModified: 5 });
      for (let i = 0; i < 2; i++) {
        const data = new DataTransfer();
        data.items.add(file);
        document.querySelector<HTMLInputElement>("#file-input")!.files = data.files;
        document.querySelector("#file-input")!.dispatchEvent(new Event("change", { bubbles: true }));
      }
    }, (await plainJpeg()).toString("base64"));
    await expect(page.locator("#filelist .filerow")).toHaveCount(1);
  });

  test(`${path} an error shows once, as text, and only offers what's there`, async ({ page }) => {
    await openTool(page, path);
    const nasty = "<img src=x onerror=window.pwned=1>.jpg";
    const damaged = photo(nasty, Buffer.from("not a picture"));
    const error = page.locator("#state-error");
    const carryOn = page.locator("#remove-continue-btn");

    await add(page, damaged);
    await page.locator("#convert-btn").click();
    await expect(page.locator("#err-title")).toBeFocused();
    await expect(error).toContainText(nasty);
    await expect(error.locator("img")).toHaveCount(0);
    await expect(error.getByText(/looks corrupted/)).toHaveCount(1);
    await expect(carryOn).toBeHidden();
    await page.locator("#try-another-btn").click();
    await expect(page.locator("#browse-btn")).toBeFocused();

    // A name in the size message was markup too.
    await dropSized(page, { name: nasty, type: "image/jpeg", size: 50 * 1024 * 1024 + 1 });
    await expect(page.locator("#err-title")).toHaveText("File too large");
    await expect(error).toContainText(nasty);
    await expect(error.locator("img")).toHaveCount(0);
    expect(await page.evaluate(() => (window as { pwned?: number }).pwned)).toBeUndefined();
    await expect(carryOn).toBeHidden();
    await page.locator("#try-another-btn").click();

    // With good photos left, carrying on does just that. Twice, as the button
    // used to remember every error before.
    await add(page, photo("good.jpg", await plainJpeg()));
    for (let i = 0; i < 2; i++) {
      await add(page, damaged);
      await page.locator("#convert-btn").click();
      await expect(carryOn).toHaveText("Leave it out and continue");
      await carryOn.click();
      await expect(page.locator("#filelist .filerow")).toHaveCount(1);
      await expect(page.locator("#filelist")).toContainText("good.jpg");
    }
    await page.locator("#convert-btn").click();
    await expect(page.locator("#state-done")).toBeVisible();
    await expect(page.locator("#done-title")).toBeFocused();
  });

  test(`${path} takes exactly 50 MB, and says what it left out`, async ({ page }) => {
    await openTool(page, path);
    await expect(page.locator("#dz-hint")).toContainText("up to 10 files, 50 MB each");
    await dropSized(page, { name: "limit.jpg", type: "image/jpeg", size: 50 * 1024 * 1024 });
    await expect(page.locator("#filelist .filerow")).toHaveCount(1);
    await page.locator("#filelist .icon-btn").click();

    const one = await plainJpeg();
    await add(page, ...Array.from({ length: 12 }, (_, i) => photo(`p${i}.jpg`, one)));
    await expect(page.locator("#filelist .filerow")).toHaveCount(10);
    await expect(page.locator("#left-out")).toHaveText(/2 of 12 files were left out.*Over the limit of 10 at a time \(2\): p10\.jpg, p11\.jpg/);
    await page.locator("#filelist .icon-btn").first().click();
    await add(page, photo("late.jpg", one));
    await expect(page.locator("#left-out")).toBeHidden();
  });

  test(`${path} offline: one photo works, a ZIP says what's missing`, async ({ page }) => {
    await openTool(page, path);
    await cutOff(page);
    await add(page, photo("a.jpg", await plainJpeg()));
    await page.locator("#convert-btn").click();
    expect((await save(page)).name).toBe(`a${suffix}.jpg`);

    await page.locator("#convert-another-btn").click();
    await add(page, photo("a.jpg", await plainJpeg()), photo("b.jpg", await plainJpeg()));
    await page.locator("#convert-btn").click();
    await page.locator("#download-all-btn").click();
    const note = page.locator("#save-error");
    await expect(note).toContainText("Check your connection");
    await expect(note).toContainText("one at a time");
    await expect(note.locator("[data-reload]")).toBeVisible();
    const [d] = await Promise.all([
      page.waitForEvent("download"),
      page.locator("#results-list .filerow button").first().click(),
    ]);
    expect(d.suggestedFilename()).toBe(`a${suffix}.jpg`);
  });

  test(`${path} a cancelled batch doesn't come back`, async ({ page }) => {
    await openTool(page, path);
    // Hold the first photo half way.
    await page.evaluate(() => {
      const real = window.createImageBitmap.bind(window) as (f: File) => Promise<ImageBitmap>;
      const w = window as unknown as { release: () => void; createImageBitmap: unknown };
      let held = new Promise<void>((r) => (w.release = r));
      w.createImageBitmap = async (f: File) => {
        if (f.name === "slow.jpg") await held;
        return real(f);
      };
    });
    const one = await plainJpeg();
    await add(page, photo("slow.jpg", one), photo("after.jpg", one));
    await page.locator("#convert-btn").click();
    await expect(page.locator("#proc-status")).toHaveText(/1 of 2 · slow\.jpg/);
    await page.locator("#cancel-btn").click();
    await add(page, photo("new.jpg", one));
    await page.locator("#convert-btn").click();
    await expect(page.locator("#state-done")).toBeVisible();
    await page.evaluate(() => (window as unknown as { release: () => void }).release());
    await page.waitForTimeout(500);
    await expect(page.locator("#results-list .file-name")).toHaveText([`new${suffix}.jpg`]);
    await expect(page.locator("#done-title")).toContainText(/1 (photo|image)\b/);
  });
}

test("remove EXIF: the extension is the type of the bytes", async ({ page }) => {
  // Safari's canvas gives a PNG when asked for a WebP.
  for (const file of [photo("a.webp", await clearWebp()), photo("b.png", await plainPng()), photo("c.jpeg", await plainJpeg())]) {
    await openTool(page, "/remove-exif/");
    await add(page, file);
    await page.locator("#convert-btn").click();
    const { name, bytes } = await save(page);
    expect(name.split(".").pop()).toBe(typeOf(bytes));
  }
});

test("remove EXIF: not being able to list the metadata is said apart from cleaning it", async ({ page }) => {
  const full = exifBlock(FULL);
  const sub = page.locator("#done-sub");
  await openTool(page, "/remove-exif/");
  await add(page, photo("ok.jpg", await jpeg({ exif: full })));
  await page.locator("#convert-btn").click();
  await expect(sub).toHaveText("Metadata stripped");

  await page.locator("#convert-another-btn").click();
  const garbled = await jpeg({ exif: Buffer.concat([full.subarray(0, 8), Buffer.alloc(60, 255)]) });
  await add(page, photo("ok.jpg", await jpeg({ exif: full })), photo("bad.jpg", garbled));
  await page.locator("#convert-btn").click();
  await expect(sub).toContainText("Metadata stripped");
  await expect(sub).toContainText("We couldn't read what was in 1 of the originals");

  // The list comes from code that's fetched on first use. Without it the photo
  // is still cleaned, and nobody is told the photo was unreadable.
  await openTool(page, "/remove-exif/");
  await cutOff(page);
  await add(page, photo("ok.jpg", await jpeg({ exif: full })));
  await page.locator("#convert-btn").click();
  await expect(sub).toContainText("Metadata stripped");
  await expect(sub).toContainText("didn't load");
  await expect(sub).not.toContainText("couldn't read");
  await page.locator(".meta-panel summary").click();
  await expect(page.locator(".meta-panel")).toContainText("didn't load");
  expect((await save(page)).bytes.includes("SERIAL-12345")).toBe(false);
});

test("resize image: a size out of range is refused where it's typed", async ({ page }) => {
  await openTool(page, "/resize-image/");
  await add(page, photo("a.jpg", await plainJpeg()));
  await page.locator("#preset-select").selectOption("custom");
  for (const [value, ok] of [["8001", false], ["0", false], ["8000", true]] as const) {
    await page.locator("#custom-w").fill(value);
    await page.locator("#custom-h").fill("10");
    await page.locator("#convert-btn").click();
    if (ok) await expect(page.locator("#done-sub")).toHaveText("Resized to 8000×10 px");
    else {
      await expect(page.locator("#dim-error")).toHaveText("Enter a width and a height from 1 to 8000 pixels.");
      await expect(page.locator("#custom-w")).toBeFocused();
    }
  }
});
