// /jfif-to-webp/: a JPEG under a .jfif name goes in, a WebP comes out.

import { expect, test, type Page } from "@playwright/test";
import { downloadBytes, watchOrigins } from "./helpers";
import { plainJpeg } from "./photo-fixtures";

const PATH = "/jfif-to-webp/";

/** What this browser's canvas really produces when asked for WebP. */
const canvasWebpType = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<string | undefined>((resolve) => {
        const c = document.createElement("canvas");
        c.width = c.height = 8;
        c.getContext("2d")!.fillRect(0, 0, 8, 8);
        c.toBlob((b) => resolve(b?.type), "image/webp", 0.8);
      }),
  );

test("title and heading", async ({ page }) => {
  await page.goto(PATH);
  await expect(page).toHaveTitle(
    "Convert JFIF to WebP — Free, Private, No Upload · Latch Tools",
  );
  await expect(page.locator("h1")).toHaveText("JFIF to WebP converter");
});

test("converts a .jfif and downloads <stem>.webp", async ({
  page,
  baseURL,
  browserName,
}) => {
  const origins = watchOrigins(page, baseURL!);
  await page.goto(PATH);

  // No MIME type, so the page has to accept the file on its extension.
  await page.locator("#file-input").setInputFiles({
    name: "holiday.photo.jfif",
    mimeType: "",
    buffer: await plainJpeg(),
  });
  await expect(page.locator("#filelist .file-name")).toHaveText(
    "holiday.photo.jfif",
  );
  await expect(page.locator("#filelist .file-sub")).toHaveText(/\d (B|KB)$/);

  await page.locator("#convert-btn").click();
  await expect(page.locator("#state-done")).toBeVisible();

  const downloading = page.waitForEvent("download");
  await page.locator("#download-all-btn").click();
  const download = await downloading;
  expect(download.suggestedFilename()).toBe("holiday.photo.webp");

  // Real WebP in every browser. WebKit's canvas can't encode WebP (it hands
  // back a PNG), so there the page has to take its WASM encoder path.
  const bytes = Buffer.from(await downloadBytes(download));
  expect(bytes.toString("latin1", 0, 4)).toBe("RIFF");
  expect(bytes.toString("latin1", 8, 12)).toBe("WEBP");
  if (browserName === "chromium") {
    expect(await canvasWebpType(page)).toBe("image/webp");
  }

  // And it is the same picture: the WebP decodes to the source's dimensions.
  const source = await plainJpeg();
  const sizes = await page.evaluate(
    async ([webp, jpeg]) => {
      const size = async (b64: string, type: string) => {
        const raw = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
        const bmp = await createImageBitmap(new Blob([raw], { type }));
        return [bmp.width, bmp.height];
      };
      return [await size(webp, "image/webp"), await size(jpeg, "image/jpeg")];
    },
    [bytes.toString("base64"), Buffer.from(source).toString("base64")],
  );
  expect(sizes[0]).toEqual(sizes[1]);

  origins.assertNoneOffOrigin();
});

test("a .txt file is refused in plain language", async ({ page }) => {
  await page.goto(PATH);
  await page.locator("#file-input").setInputFiles({
    name: "notes.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("not an image"),
  });
  await expect(page.locator("#err-title")).toHaveText("Unsupported file type");
  await expect(page.locator("#err-message")).toHaveText(
    "Please drop a .jfif file.",
  );
  await expect(page.locator("#state-selected")).toBeHidden();
});
