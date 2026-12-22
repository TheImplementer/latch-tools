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
