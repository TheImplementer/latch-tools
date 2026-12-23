// The converters that write WebP. Safari's canvas can't, so WebKit takes the
// WASM encoder in src/lib/webpEncode.ts and the same assertions hold there.
// webp-converters.spec.ts and jfif-to-webp.spec.ts check the bytes themselves.

import { expect, test, type Page } from "@playwright/test";
import sharp from "sharp";
import {
  describeConverter,
  dropFiles,
  openConverter,
  save,
  twoTone,
} from "./converter-suite";
import { downloadBytes } from "./helpers";
import { exifBlock, jpeg as jpegWith, short } from "./photo-fixtures";

const jpeg = () => twoTone().jpeg({ quality: 95 }).toBuffer();

const shared = {
  format: "webp" as const,
  outExt: ".webp",
  quality: 80,
  codec: "webpEncode",
};
const ALL = [
  {
    ...shared,
    path: "/png-to-webp/",
    file: {
      name: "logo.v2.png",
      mimeType: "image/png",
      buffer: () => twoTone().png().toBuffer(),
    },
    saves: "logo.v2.webp",
    zipName: "png-to-webp.zip",
    ext: ".png",
  },
  {
    ...shared,
    path: "/jpg-to-webp/",
    file: { name: "beach.jpg", mimeType: "image/jpeg", buffer: jpeg },
    saves: "beach.webp",
    zipName: "jpg-to-webp.zip",
    ext: ".jpg",
  },
  {
    ...shared,
    path: "/avif-to-webp/",
    file: {
      name: "sky.avif",
      mimeType: "image/avif",
      buffer: () => twoTone().avif({ quality: 80 }).toBuffer(),
    },
    saves: "sky.webp",
    zipName: "avif-to-webp.zip",
    ext: ".avif",
  },
  {
    ...shared,
    path: "/jfif-to-webp/",
    // No MIME type: Windows often has none for .jfif.
    file: { name: "holiday.photo.jfif", mimeType: "", buffer: jpeg },
    saves: "holiday.photo.webp",
    zipName: "jfif-to-webp.zip",
    ext: ".jfif",
  },
];

ALL.forEach(describeConverter);

/** Left third clear, middle half-transparent red, right solid blue. */
const seeThrough = () => {
  const third = (r: number, g: number, b: number, a: number) =>
    Buffer.from(Array.from({ length: 32 }, () => [r, g, b, a]).flat());
  const row = Buffer.concat([
    third(0, 0, 0, 0),
    third(255, 0, 0, 128),
    third(0, 0, 255, 255),
  ]);
  return sharp(Buffer.concat(Array.from({ length: 32 }, () => row)), {
    raw: { width: 96, height: 32, channels: 4 },
  });
};

async function convertAndSave(page: Page): Promise<Buffer> {
  await page.locator("#convert-btn").click();
  await expect(page.locator("#state-done")).toBeVisible();
  return Buffer.from(
    await downloadBytes(await save(page, "#download-all-btn")),
  );
}

for (const [path, name] of [
  ["/png-to-webp/", "logo.png"],
  ["/avif-to-webp/", "logo.avif"],
]) {
  test(`${path} keeps clear and half-clear areas`, async ({ page }) => {
    const bytes = name.endsWith(".png")
      ? await seeThrough().png().toBuffer()
      : await seeThrough().avif({ lossless: true }).toBuffer();
    await openConverter(page, path);
    await dropFiles(page, [{ name, bytes }]);
    await expect(page.locator("#quality-slider")).toBeVisible();
    await expect(page.locator("#bg-color")).toHaveCount(0);

    const out = await convertAndSave(page);
    const { data, info } = await sharp(out)
      .raw()
      .toBuffer({ resolveWithObject: true });
    expect(info.channels).toBe(4);
    const at = (x: number) => {
      const i = (16 * info.width + x) * 4;
      return [...data.subarray(i, i + 4)];
    };
    expect(at(16)[3]).toBe(0);
    expect(Math.abs(at(48)[3] - 128)).toBeLessThanOrEqual(2);
    expect(at(48)[0]).toBeGreaterThan(at(48)[2] + 150);
    expect(at(80)[3]).toBe(255);
    expect(at(80)[2]).toBeGreaterThan(at(80)[0] + 150);
  });
}

test("a JPG stored on its side comes out upright", async ({ page }) => {
  // Orientation 6: the camera was held upright, so 64 × 48 pixels show as 48 × 64.
  const bytes = await jpegWith({
    exif: exifBlock({ ifd0: { 0x0112: short(6) } }),
  });
  await openConverter(page, "/jpg-to-webp/");
  await dropFiles(page, [{ name: "IMG_0012.JPEG", bytes }]);
  await expect(page.locator("#convert-btn")).toBeVisible();
  const out = await sharp(await convertAndSave(page)).metadata();
  expect([out.width, out.height]).toEqual([48, 64]);
});

test("/jfif-to-webp/ takes .jif, .jpe and a plain .jpg as well", async ({
  page,
}) => {
  await openConverter(page, "/jfif-to-webp/");
  const bytes = await jpeg();
  await dropFiles(page, [
    { name: "scan.jfif", bytes },
    { name: "scan.jif", bytes },
    { name: "old.jpe", bytes },
    { name: "photo.jpg", type: "image/jpeg", bytes },
  ]);
  await page.locator("#convert-btn").click();
  await expect(page.locator("#results-list .file-name")).toHaveText([
    "scan.webp",
    "scan (2).webp",
    "old.webp",
    "photo.webp",
  ]);
});

for (const c of ALL) {
  test(`${c.path} says so when the picture opened but couldn't be written`, async ({
    page,
  }) => {
    // What running out of memory looks like: no blob, and no pixels back.
    await page.addInitScript(() => {
      HTMLCanvasElement.prototype.toBlob = (done) => done(null);
      CanvasRenderingContext2D.prototype.getImageData = () => {
        throw new RangeError("Out of memory");
      };
    });
    await openConverter(page, c.path);
    await dropFiles(page, [
      { name: `big${c.ext}`, bytes: await c.file.buffer() },
    ]);
    await page.locator("#convert-btn").click();
    await expect(page.locator("#err-message")).toContainText(
      "couldn't save it as WebP",
    );
    await expect(page.locator("#err-message")).not.toContainText("damaged");
  });
}

test("Safari's encoder is only fetched there, and a lost download is named", async ({
  page,
  browserName,
}) => {
  const wasm: string[] = [];
  page.on("request", (r) => {
    if (/webp_enc.*\.wasm/.test(r.url())) wasm.push(r.url());
  });
  await page.route(/webp_enc.*\.wasm/, (r) => r.abort());
  await openConverter(page, "/png-to-webp/");
  const bytes = await twoTone().png().toBuffer();
  await dropFiles(page, [{ name: "logo.png", bytes }]);
  expect(wasm).toEqual([]);
  await page.locator("#convert-btn").click();
  if (browserName === "webkit") {
    await expect(page.locator("#err-title")).toHaveText(
      "Part of this tool didn't load",
    );
    expect(wasm.length).toBeGreaterThan(0);
  } else {
    await expect(page.locator("#state-done")).toBeVisible();
    expect(wasm).toEqual([]);
  }
});
