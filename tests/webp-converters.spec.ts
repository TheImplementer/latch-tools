// The converters that write WebP must write real WebP in every browser.
// WebKit's canvas can't encode WebP: asked for it, it returns a PNG. These
// pages used to save that PNG under a .webp name. They now share
// src/lib/webpEncode.ts, which checks the bytes and falls back to a WASM
// encoder, so the same assertion holds in Chromium and WebKit.

import { expect, test } from "@playwright/test";
import sharp from "sharp";
import { downloadBytes, watchOrigins } from "./helpers";
import { makeTestPng } from "./fixtures";
import { plainJpeg } from "./photo-fixtures";

const avif = () =>
  sharp({
    create: { width: 96, height: 64, channels: 3, background: "#3a7" },
  })
    .avif({ quality: 60 })
    .toBuffer();

const CASES = [
  { path: "/jpg-to-webp/", name: "beach.jpg", type: "image/jpeg", bytes: async () => Buffer.from(await plainJpeg()) },
  { path: "/png-to-webp/", name: "logo.png", type: "image/png", bytes: async () => Buffer.from(makeTestPng(120, 90)) },
  { path: "/avif-to-webp/", name: "sky.avif", type: "image/avif", bytes: avif },
];

for (const c of CASES) {
  test(`${c.path} saves real WebP bytes`, async ({ page, baseURL }) => {
    const origins = watchOrigins(page, baseURL!);
    await page.goto(c.path);

    const buffer = await c.bytes();
    await page
      .locator("#file-input")
      .setInputFiles({ name: c.name, mimeType: c.type, buffer });
    await expect(page.locator("#filelist .file-name")).toHaveText(c.name);

    await page.locator("#convert-btn").click();
    await expect(page.locator("#state-done")).toBeVisible();

    const downloading = page.waitForEvent("download");
    await page.locator("#download-all-btn").click();
    const download = await downloading;
    expect(download.suggestedFilename()).toBe(
      c.name.replace(/\.[^.]+$/, ".webp"),
    );

    const out = Buffer.from(await downloadBytes(download));
    expect(out.toString("latin1", 0, 4)).toBe("RIFF");
    expect(out.toString("latin1", 8, 12)).toBe("WEBP");

    // Same picture: the WebP decodes to the source's dimensions.
    const sizes = await page.evaluate(
      async ([webp, src, type]) => {
        const size = async (b64: string, mime: string) => {
          const raw = Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
          const bmp = await createImageBitmap(new Blob([raw], { type: mime }));
          return [bmp.width, bmp.height];
        };
        return [await size(webp, "image/webp"), await size(src, type)];
      },
      [out.toString("base64"), buffer.toString("base64"), c.type],
    );
    expect(sizes[0]).toEqual(sizes[1]);

    origins.assertNoneOffOrigin();
  });
}

// The pages that read WebP tell people an animated one comes out as a still of
// its first frame. Red, green, blue in, so red must come out.
const animatedWebp = () => {
  const colours = [
    [255, 0, 0],
    [0, 255, 0],
    [0, 0, 255],
  ];
  const [width, pageHeight] = [64, 48];
  const raw = Buffer.concat(
    colours.map((c) => Buffer.alloc(width * pageHeight * 3, Buffer.from(c))),
  );
  return sharp(raw, {
    raw: { width, height: pageHeight * colours.length, channels: 3, pageHeight },
  })
    .webp({ lossless: true, loop: 0, delay: [100, 100, 100] })
    .toBuffer();
};

for (const [path, ext] of [
  ["/webp-to-jpg/", ".jpg"],
  ["/webp-to-png/", ".png"],
  ["/webp-to-avif/", ".avif"],
  ["/webp-a-png/", ".png"],
]) {
  test(`${path} saves the first frame of an animated WebP`, async ({ page }) => {
    const buffer = await animatedWebp();
    expect((await sharp(buffer).metadata()).pages).toBe(3);

    await page.goto(path);
    await page
      .locator("#file-input")
      .setInputFiles({ name: "spin.webp", mimeType: "image/webp", buffer });
    await expect(page.locator("#filelist .file-name")).toHaveText("spin.webp");
    await page.locator("#convert-btn").click();
    await expect(page.locator("#state-done")).toBeVisible({ timeout: 20_000 });

    const downloading = page.waitForEvent("download");
    await page.locator("#download-all-btn").click();
    const download = await downloading;
    expect(download.suggestedFilename()).toBe(`spin${ext}`);

    const out = sharp(Buffer.from(await downloadBytes(download)));
    const meta = await out.metadata();
    expect([meta.width, meta.height, meta.pages ?? 1]).toEqual([64, 48, 1]);
    const [r, g, b] = (await out.stats()).channels.map((c) => c.mean);
    expect(r).toBeGreaterThan(230);
    expect(g).toBeLessThan(25);
    expect(b).toBeLessThan(25);
  });
}
