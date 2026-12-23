// The converters that need nothing but the browser's own decoder and encoder:
// PNG and WebP to JPG, WebP and JFIF to PNG, and JPG back to PNG on
// /png-to-jpg/. What an animated WebP becomes is in webp-converters.spec.ts.

import { expect, test, type Page } from "@playwright/test";
import sharp from "sharp";
import {
  describeConverter,
  dropFiles,
  openConverter,
  save,
  twoTone,
  zipNames,
} from "./converter-suite";
import { downloadBytes } from "./helpers";

const png = () => twoTone().png().toBuffer();
const webp = () => twoTone().webp({ quality: 95 }).toBuffer();
const jpeg = () => twoTone().jpeg({ quality: 95 }).toBuffer();

const PNG_TO_JPG = {
  path: "/png-to-jpg/",
  file: { name: "logo.v2.png", mimeType: "image/png", buffer: png },
  saves: "logo.v2.jpg",
  format: "jpeg" as const,
  zipName: "converted-images.zip",
  ext: ".png",
  outExt: ".jpg",
  quality: 92,
};
const WEBP_TO_JPG = {
  path: "/webp-to-jpg/",
  file: { name: "banner.webp", mimeType: "image/webp", buffer: webp },
  saves: "banner.jpg",
  format: "jpeg" as const,
  zipName: "webp-to-jpg.zip",
  ext: ".webp",
  outExt: ".jpg",
  quality: 92,
};
const WEBP_TO_PNG = {
  path: "/webp-to-png/",
  file: { name: "banner.webp", mimeType: "image/webp", buffer: webp },
  saves: "banner.png",
  format: "png" as const,
  zipName: "webp-to-png.zip",
  ext: ".webp",
  outExt: ".png",
};
const JFIF_TO_PNG = {
  path: "/jfif-to-png/",
  // No MIME type: Windows often has none for .jfif, so the name has to do.
  file: { name: "holiday.photo.jfif", mimeType: "", buffer: jpeg },
  saves: "holiday.photo.png",
  format: "png" as const,
  zipName: "jfif-to-png.zip",
  ext: ".jfif",
  outExt: ".png",
};
const ALL = [PNG_TO_JPG, WEBP_TO_JPG, WEBP_TO_PNG, JFIF_TO_PNG];

ALL.forEach(describeConverter);

/** Three 32 × 32 squares: clear, half-transparent red, solid blue. */
const seeThrough = () => {
  const square = (r: number, g: number, b: number, a: number) =>
    Buffer.from(Array.from({ length: 32 }, () => [r, g, b, a]).flat());
  const row = Buffer.concat([
    square(0, 0, 0, 0),
    square(255, 0, 0, 128),
    square(0, 0, 255, 255),
  ]);
  return sharp(Buffer.concat(Array.from({ length: 32 }, () => row)), {
    raw: { width: 96, height: 32, channels: 4 },
  });
};

/** The middle of each of the three squares. */
async function squares(bytes: Uint8Array): Promise<number[][]> {
  const { data, info } = await sharp(Buffer.from(bytes))
    .raw()
    .toBuffer({ resolveWithObject: true });
  return [16, 48, 80].map((x) => {
    const i = (16 * info.width + x) * info.channels;
    return [...data.subarray(i, i + info.channels)];
  });
}

function expectNear(actual: number[], wanted: number[], by: number) {
  const off = actual.map((v, i) => Math.abs(v - wanted[i]));
  expect(
    actual.length === wanted.length && Math.max(...off) <= by,
    `${actual} should be within ${by} of ${wanted}`,
  ).toBe(true);
}

async function convertAndSave(page: Page): Promise<Uint8Array> {
  await page.locator("#convert-btn").click();
  await expect(page.locator("#state-done")).toBeVisible();
  return downloadBytes(await save(page, "#download-all-btn"));
}

// ---- Transparency ----

for (const [path, file] of [
  ["/png-to-jpg/", "logo.png"],
  ["/webp-to-jpg/", "logo.webp"],
]) {
  test(`${path} puts the chosen colour behind clear areas`, async ({ page }) => {
    const bytes = file.endsWith(".png")
      ? await seeThrough().png().toBuffer()
      : await seeThrough().webp({ lossless: true }).toBuffer();
    await openConverter(page, path);
    await dropFiles(page, [{ name: file, bytes }]);
    await page.getByLabel("Quality").fill("100");

    // White unless told otherwise.
    const colour = page.getByLabel("Transparent areas filled with");
    await expect(colour).toHaveValue("#ffffff");
    const plain = await squares(await convertAndSave(page));
    expectNear(plain[0], [255, 255, 255], 6);
    expectNear(plain[1], [255, 127, 127], 10);
    expectNear(plain[2], [0, 0, 255], 10);

    // The choice is kept for the next job, and so is the swatch that shows it.
    await page.locator("#convert-another-btn").click();
    await dropFiles(page, [{ name: file, bytes }]);
    await colour.fill("#00c800");
    const green = await squares(await convertAndSave(page));
    expectNear(green[0], [0, 200, 0], 6);
    expectNear(green[1], [128, 100, 0], 10);
    expectNear(green[2], [0, 0, 255], 10);
    await page.locator("#convert-another-btn").click();
    await dropFiles(page, [{ name: file, bytes }]);
    await expect(colour).toHaveValue("#00c800");
    await expect(page.locator("#color-preview")).toHaveCSS(
      "background-color",
      "rgb(0, 200, 0)",
    );
  });
}

test("/webp-to-png/ keeps clear and half-clear areas, and has no options", async ({
  page,
}) => {
  await openConverter(page, "/webp-to-png/");
  const bytes = await seeThrough().webp({ lossless: true }).toBuffer();
  await dropFiles(page, [{ name: "logo.webp", bytes }]);
  await expect(page.locator("#convert-btn")).toBeVisible();
  await expect(page.locator("#quality-slider, #bg-color")).toHaveCount(0);
  const [clear, half, solid] = await squares(await convertAndSave(page));
  expect(clear[3]).toBe(0);
  expectNear(half, [255, 0, 0, 128], 1);
  expect(solid).toEqual([0, 0, 255, 255]);
});

// ---- JPG to PNG, on the page that goes both ways ----

test("/png-to-jpg/ turns a JPG into a PNG, and turns back afterwards", async ({
  page,
}) => {
  await openConverter(page, "/png-to-jpg/");
  // Fine grain, so that a second round of compression would show. Full colour
  // resolution, because engines enlarge reduced colour differently.
  const source = await sharp({
    create: {
      width: 96,
      height: 64,
      channels: 3,
      background: "#808080",
      noise: { type: "gaussian", mean: 128, sigma: 40 },
    },
  })
    .jpeg({ quality: 90, chromaSubsampling: "4:4:4" })
    .toBuffer();
  const pills = page.locator("#pill-from, #pill-to");
  await expect(pills).toHaveText(["PNG", "JPG"]);

  await dropFiles(page, [
    { name: "photo.jpeg", type: "image/jpeg", bytes: source },
  ]);
  await expect(pills).toHaveText(["JPG", "PNG"]);
  await expect(page.locator("#convert-label")).toHaveText("Convert to PNG");
  await expect(page.locator("#batch-summary")).toContainText("as a PNG");
  // Neither means anything for a PNG.
  await expect(page.locator("#quality-slider")).toBeHidden();
  await expect(page.locator("#bg-color")).toBeHidden();

  await page.locator("#convert-btn").click();
  await expect(page.locator("#download-all-label")).toHaveText("Download PNG");
  const download = await save(page, "#download-all-btn");
  expect(download.suggestedFilename()).toBe("photo.png");
  const out = Buffer.from(await downloadBytes(download));
  expect((await sharp(out).metadata()).format).toBe("png");
  // The JPG's pixels as they were, not compressed a second time.
  const pixels = (b: Buffer) => sharp(b).removeAlpha().raw().toBuffer();
  const [before, after] = [await pixels(source), await pixels(out)];
  expect(after.length).toBe(before.length);
  let worst = 0;
  before.forEach((v, i) => (worst = Math.max(worst, Math.abs(v - after[i]))));
  expect(worst).toBeLessThanOrEqual(3);

  await page.locator("#convert-another-btn").click();
  await expect(pills).toHaveText(["PNG", "JPG"]);
  await dropFiles(page, [{ name: "logo.png", bytes: await png() }]);
  await expect(page.locator("#convert-label")).toHaveText("Convert to JPG");
  await expect(page.locator("#quality-slider")).toBeVisible();
  await expect(page.locator("#bg-color")).toBeVisible();
});

test("/png-to-jpg/ saves JPGs as a batch of PNGs too", async ({ page }) => {
  await openConverter(page, "/png-to-jpg/");
  const bytes = await jpeg();
  await dropFiles(page, [
    { name: "photo.jpg", bytes },
    { name: "photo.jpeg", bytes },
  ]);
  await page.locator("#convert-btn").click();
  await expect(page.locator("#state-done")).toBeVisible();
  const zip = await save(page, "#download-all-btn");
  expect(zip.suggestedFilename()).toBe("converted-images.zip");
  expect(await zipNames(await downloadBytes(zip))).toEqual([
    "photo.png",
    "photo (2).png",
  ]);
});

test("/png-to-jpg/ goes by the first file and names the ones it left out", async ({
  page,
}) => {
  await openConverter(page, "/png-to-jpg/");
  const files = [
    { name: "logo.png", bytes: await png() },
    { name: "photo.jpg", bytes: await jpeg() },
    { name: "notes.txt" },
  ];
  for (const [order, kept, other] of [
    [files, "logo.png", "photo.jpg"],
    [[files[1], files[0], files[2]], "photo.jpg", "logo.png"],
  ] as const) {
    await dropFiles(page, [...order]);
    await expect(page.locator("#filelist .file-name")).toHaveText([kept]);
    await expect(page.locator("#left-out li")).toHaveText([
      `A different type from the first file (1): ${other}`,
      "Not a .png or .jpg file (1): notes.txt",
    ]);
    await page.locator("#filelist button").click();
  }

  await dropFiles(page, [{ name: "notes.txt" }]);
  await expect(page.locator("#err-message")).toHaveText(
    "Please drop a .png or .jpg file.",
  );
});

test("/jfif-to-png/ takes .jif, .jpe and a plain .jpg as well", async ({
  page,
}) => {
  await openConverter(page, "/jfif-to-png/");
  const bytes = await jpeg();
  await dropFiles(page, [
    { name: "scan.jfif", bytes },
    { name: "scan.jif", bytes },
    { name: "old.jpe", bytes },
    { name: "photo.jpg", type: "image/jpeg", bytes },
  ]);
  await page.locator("#convert-btn").click();
  await expect(page.locator("#results-list .file-name")).toHaveText([
    "scan.png",
    "scan (2).png",
    "old.png",
    "photo.png",
  ]);
});

// ---- What works without a connection ----
//
// These four pages say that converting works once the page has loaded and that
// a ZIP doesn't. Only requests to a server are refused: setOffline() would
// block blob: URLs in WebKit too, which losing the connection doesn't do.

for (const c of ALL) {
  test(`${c.path} converts with the network gone, but can't make a ZIP`, async ({
    page,
  }) => {
    await openConverter(page, c.path);
    await page.waitForLoadState("networkidle");
    await page.route(/^https?:/, (r) => r.abort());

    const bytes = await c.file.buffer();
    await dropFiles(page, [{ name: `one${c.ext}`, bytes }]);
    await page.locator("#convert-btn").click();
    await expect(page.locator("#state-done")).toBeVisible();
    const one = await save(page, "#download-all-btn");
    expect(one.suggestedFilename()).toBe(`one${c.outExt}`);
    const out = Buffer.from(await downloadBytes(one));
    expect((await sharp(out).metadata()).format).toBe(c.format);

    await page.locator("#convert-another-btn").click();
    await dropFiles(page, [
      { name: `one${c.ext}`, bytes },
      { name: `two${c.ext}`, bytes },
    ]);
    await page.locator("#convert-btn").click();
    await expect(page.locator("#state-done")).toBeVisible();
    await page.locator("#download-all-btn").click();
    await expect(page.locator("#save-note")).toContainText(
      "The ZIP couldn't be made because part of this tool didn't download",
    );
    // One at a time still works.
    const second = page.locator("#results-list .filerow").nth(1);
    const downloading = page.waitForEvent("download");
    await second.getByRole("button").click();
    expect((await downloading).suggestedFilename()).toBe(`two${c.outExt}`);
  });
}
