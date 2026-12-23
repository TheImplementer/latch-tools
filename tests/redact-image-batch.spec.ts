// What an image batch hands back: names, formats, counts and effects.

import { expect, test, type Page } from "@playwright/test";
import JSZip from "jszip";
import {
  CONTROL_RECT,
  SECRET_RECT,
  makeTestPng,
} from "./fixtures";
import { downloadBytes, dragBox, inset, openTool, sampleRect } from "./helpers";
import { clearWebp, plainJpeg } from "./photo-fixtures";

const el = (page: Page, name: string) => page.locator(`[data-el="${name}"]`);
const panel = (page: Page, name: string) =>
  page.locator(`[data-panel="${name}"]`);
const png = (name = "photo.png", w = 800, h = 1000) => ({
  name,
  mimeType: "image/png",
  buffer: Buffer.from(makeTestPng(w, h)),
});
const jpg = async (name: string, mimeType = "image/jpeg") => ({
  name,
  mimeType,
  buffer: Buffer.from(await plainJpeg()),
});
type Files = Parameters<ReturnType<Page["locator"]>["setInputFiles"]>[0];
async function open(page: Page, files: Files, path = "/redact-image/") {
  await openTool(page, path);
  await el(page, "file-input").setInputFiles(files);
  await expect(panel(page, "editor")).toBeVisible();
}
async function exportNow(page: Page) {
  await el(page, "apply-btn").click();
  await expect(panel(page, "done")).toBeVisible();
}
async function download(page: Page) {
  const [d] = await Promise.all([
    page.waitForEvent("download"),
    el(page, "download-btn").click(),
  ]);
  return { name: d.suggestedFilename(), bytes: await downloadBytes(d) };
}
const isJpeg = (b: Uint8Array) => b[0] === 0xff && b[1] === 0xd8;
const isPng = (b: Uint8Array) => b[0] === 0x89 && b[1] === 0x50;

test("same-named outputs all reach the ZIP", async ({ page }) => {
  // Three names that all come down to scan-redacted.jpg, one by case alone,
  // and one that is already called what the second would be renamed to.
  await open(page, [
    await jpg("scan.jpg"),
    await jpg("scan.jpeg"),
    await jpg("SCAN.jpg"),
    await jpg("scan-redacted (2).jpg"),
  ]);
  await dragBox(page, el(page, "stage"), SECRET_RECT);
  await el(page, "apply-all-btn").click();
  await exportNow(page);
  await expect(el(page, "done-title")).toHaveText("Your 4 images are ready");
  await expect(el(page, "done-file")).toContainText(
    "redacted-images.zip · 4 files",
  );
  const { name, bytes } = await download(page);
  expect(name).toBe("redacted-images.zip");
  await expect(el(page, "done-status")).toContainText(
    "Download started: redacted-images.zip",
  );
  const names = Object.keys((await JSZip.loadAsync(bytes)).files);
  expect(names).toHaveLength(4);
  expect(new Set(names.map((n) => n.toLowerCase())).size).toBe(4);
  expect(names).toContain("scan-redacted.jpg");
  expect(names).toContain("scan-redacted (2).jpg");
});

test("each file's extension matches what is in it", async ({ page }) => {
  await open(page, [
    await jpg("a.jpg"),
    png("b.png"),
    {
      name: "c.webp",
      mimeType: "image/webp",
      buffer: Buffer.from(await clearWebp()),
    },
    // A JPEG with the wrong extension: its type is what counts.
    await jpg("d.png"),
  ]);
  await dragBox(page, el(page, "stage"), SECRET_RECT);
  await el(page, "apply-all-btn").click();
  await exportNow(page);
  await expect(el(page, "done-sub")).toContainText(
    "WebP images are saved as PNG.",
  );
  const zip = await JSZip.loadAsync((await download(page)).bytes);
  const names = Object.keys(zip.files).sort();
  expect(names).toEqual([
    "a-redacted.jpg",
    "b-redacted.png",
    "c-redacted.png",
    "d-redacted.jpg",
  ]);
  for (const n of names) {
    const b = await zip.file(n)!.async("uint8array");
    expect(n.endsWith(".jpg") ? isJpeg(b) : isPng(b), n).toBe(true);
  }
});

test("if the ZIP can't be made, every image is still handed over", async ({
  page,
}) => {
  await open(page, [png("one.png"), png("two.png")]);
  await dragBox(page, el(page, "stage"), SECRET_RECT);
  await el(page, "apply-all-btn").click();
  await exportNow(page);
  await page.route(/^https?:/, (r) => r.abort());
  const got: string[] = [];
  page.on("download", (d) => got.push(d.suggestedFilename()));
  await el(page, "download-btn").click();
  await expect(el(page, "done-status")).toContainText(
    "couldn't make the ZIP, so your 2 images are downloading one at a time",
  );
  await expect
    .poll(() => got.slice().sort())
    .toEqual(["one-redacted.png", "two-redacted.png"]);
});

test("the picker and the tool accept the same formats, and say what was left out", async ({
  page,
}) => {
  const gif = {
    name: "loop.gif",
    mimeType: "image/gif",
    buffer: Buffer.from(
      "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
      "base64",
    ),
  };
  await openTool(page, "/redact-image/");
  await expect(el(page, "file-input")).toHaveAttribute(
    "accept",
    "image/jpeg,image/png,image/webp",
  );
  await el(page, "file-input").setInputFiles([png(), gif]);
  await expect(panel(page, "editor")).toBeVisible();
  await expect(el(page, "editor-hint")).toHaveText(
    "Left out 1 file that isn't JPEG, PNG or WebP: loop.gif.",
  );
});

test("adding a file that can't be used keeps the boxes already drawn", async ({
  page,
}) => {
  await open(page, [png("one.png"), png("two.png")]);
  await dragBox(page, el(page, "stage"), SECRET_RECT);
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    el(page, "strip-add").click(),
  ]);
  await chooser.setFiles({
    name: "notes.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("no"),
  });
  await expect(el(page, "editor-hint")).toContainText("Unsupported file type");
  await expect(panel(page, "editor")).toBeVisible();
  await expect(page.locator('[data-thumb="0"] .strip-badge')).toHaveText("1");
});

test("the effect applies to every box, says what it's for, and shows in the file", async ({
  page,
}) => {
  await open(page, [png("one.png"), png("two.png"), png("three.png")]);
  const note = el(page, "effect-note");
  await expect(note).toHaveText(
    "Covers every box on every image with solid black. Nothing under it is kept.",
  );
  const stage = el(page, "stage");
  await dragBox(page, stage, SECRET_RECT);
  await page.locator('[data-thumb="1"]').click();
  await expect(el(page, "widget-title")).toHaveText("Image 2 of 3");
  // Half on the cyan block and half off, so blurring has something to mix.
  const edge = { ...CONTROL_RECT, y: CONTROL_RECT.y + 0.05 };
  await dragBox(page, stage, edge);

  const sample = async (label: string, suffix: string) => {
    await page.locator(".seg", { hasText: label }).click();
    if (label !== "Black out") {
      await expect(note).toContainText("every box on every image");
      await expect(note).toContainText(
        "use Black out for names, numbers and other identifiers",
      );
    }
    await exportNow(page);
    await expect(el(page, "done-sub")).toContainText("2 boxes");
    await expect(el(page, "done-sub")).toContainText("on 2 images");
    await expect(el(page, "done-sub")).toContainText(
      "1 image with no boxes was left out.",
    );
    const { name, bytes } = await download(page);
    expect(name).toBe(`${suffix}-images.zip`);
    const zip = await JSZip.loadAsync(bytes);
    expect(Object.keys(zip.files)).toEqual([
      `one-${suffix}.png`,
      `two-${suffix}.png`,
    ]);
    const two = await zip.file(`two-${suffix}.png`)!.async("uint8array");
    return sampleRect(page, two, "image/png", inset(edge));
  };
  const redo = async () => {
    await el(page, "another-btn").click();
    await expect(el(page, "browse-btn")).toBeFocused();
    await expect(el(page, "widget-title")).toHaveText(
      "Black out sensitive details",
    );
    await el(page, "file-input").setInputFiles([
      png("one.png"),
      png("two.png"),
      png("three.png"),
    ]);
    await expect(panel(page, "editor")).toBeVisible();
    await dragBox(page, stage, SECRET_RECT);
    await page.locator('[data-thumb="1"]').click();
    await expect(el(page, "widget-title")).toHaveText("Image 2 of 3");
    await dragBox(page, stage, edge);
  };

  expect((await sample("Black out", "redacted")).max).toBeLessThan(8);
  // Untouched, this area is exactly two colours: cyan at 146 and white at 255.
  // Blurred or pixelated, neither end survives across the whole of it and
  // nothing is black.
  for (const [label, suffix] of [
    ["Blur", "blurred"],
    ["Pixelate", "pixelated"],
  ]) {
    await redo();
    const s = await sample(label, suffix);
    expect(s.min, `${label} isn't a black bar`).toBeGreaterThan(100);
    expect(s.mean).toBeGreaterThan(150);
    expect(s.mean).toBeLessThan(250);
  }
});
