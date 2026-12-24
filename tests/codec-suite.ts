// What the AVIF, JPEG XL and HEIC to PNG pages say about the network, tested as
// said: which need a connection for the first conversion, and which don't.

import { expect, test, type Page } from "@playwright/test";
import { openConverter, save, type ConverterCase } from "./converter-suite";
import { downloadBytes } from "./helpers";

/** Requests to a server only. setOffline() also blocks blob: in WebKit. */
export const cutNetwork = (page: Page) =>
  page.route(/^https?:/, (r) => r.abort());

/** Choose files, convert them, and give back what one Save or Download gave. */
export async function convertTo(
  page: Page,
  files: { name: string; mimeType: string; buffer: Buffer }[],
): Promise<Buffer> {
  await page.locator("#file-input").setInputFiles(files);
  await page.locator("#convert-btn").click();
  await expect(page.locator("#state-done")).toBeVisible();
  const download = await save(page, "#download-all-btn");
  return Buffer.from(await downloadBytes(download));
}

export function describeNetwork(c: ConverterCase) {
  const file = async () => ({
    name: c.file.name,
    mimeType: c.file.mimeType,
    buffer: await c.file.buffer(),
  });

  test(`${c.path} fetches nothing until Convert, codec and WASM included`, async ({
    page,
  }) => {
    const asked: string[] = [];
    page.on("request", (r) => {
      if (/^http/.test(r.url())) asked.push(r.url());
    });
    await openConverter(page, c.path);
    await page.waitForLoadState("networkidle");
    expect(
      asked.filter((u) => /\.wasm|_enc|_dec|heic2any|jszip/.test(u)),
    ).toEqual([]);

    const before = asked.length;
    await page.locator("#file-input").setInputFiles([await file()]);
    await expect(page.locator("#state-selected")).toBeVisible();
    await page.waitForLoadState("networkidle");
    expect(asked.slice(before)).toEqual([]);

    await page.locator("#convert-btn").click();
    await expect(page.locator("#state-done")).toBeVisible();
    // No codec: the browser does it all, and nothing is fetched at all.
    if (!c.codec) expect(asked.slice(before)).toEqual([]);
  });

  if (c.codec) {
    test(`${c.path} needs a connection for the first conversion only`, async ({
      page,
    }) => {
      await openConverter(page, c.path);
      await page.waitForLoadState("networkidle");
      await cutNetwork(page);
      await page.locator("#file-input").setInputFiles([await file()]);
      await page.locator("#convert-btn").click();
      await expect(page.locator("#err-title")).toHaveText(
        "Part of this tool didn't load",
      );

      await page.unroute(/^https?:/);
      // The page's own button, not a plain reload: see reloadPage().
      const reloaded = page.waitForEvent("load");
      await page.locator("#reload-btn").click();
      await reloaded;
      await page.locator('[data-ready="true"]').waitFor();
      await convertTo(page, [await file()]);
      await cutNetwork(page);
      await page.locator("#convert-another-btn").click();
      expect((await convertTo(page, [await file()])).length).toBeGreaterThan(0);

      const said = page.locator(".faq-a", { hasText: "stay connected" });
      await expect(said).toHaveCount(1);
      await expect(page.locator("body")).not.toContainText(/working offline/);
    });
  } else {
    test(`${c.path} works with the network gone, except for a ZIP`, async ({
      page,
    }) => {
      await openConverter(page, c.path);
      await page.waitForLoadState("networkidle");
      await cutNetwork(page);
      expect((await convertTo(page, [await file()])).length).toBeGreaterThan(0);

      await page.locator("#convert-another-btn").click();
      const { buffer, mimeType } = await file();
      await page.locator("#file-input").setInputFiles([
        { name: `one${c.ext}`, mimeType, buffer },
        { name: `two${c.ext}`, mimeType, buffer },
      ]);
      await page.locator("#convert-btn").click();
      await expect(page.locator("#state-done")).toBeVisible();
      await page.locator("#download-all-btn").click();
      await expect(page.locator("#save-note")).toContainText(
        "part of this tool didn't download",
      );
      const downloading = page.waitForEvent("download");
      await page.locator("#results-list button").first().click();
      expect((await downloading).suggestedFilename()).toBe(`one${c.outExt}`);
    });
  }
}
