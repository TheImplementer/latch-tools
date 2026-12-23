// /svg-to-png/ and /svg-to-jpg/: the shared converter, plus an output size and
// a preview of the first file.

import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test, type Page } from "@playwright/test";
import sharp from "sharp";
import {
  describeConverter,
  dropFiles,
  openConverter,
  save,
} from "./converter-suite";
import { downloadBytes } from "./helpers";
import { expectStructuredDataMatches } from "./structured-data";

const MAX = 16_384;
const svg = (attributes: string, body: string) =>
  Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" ${attributes}>${body}</svg>`,
  );
const twoTone = svg(
  'width="96" height="64"',
  '<rect width="48" height="64" fill="#c82828"/><rect x="48" width="48" height="64" fill="#1e3cc8"/>',
);
/** Red on the left, nothing on the right. */
const halfClear = (attributes: string) =>
  svg(attributes, '<rect width="20" height="20" fill="#ff0000"/>');
const blank = (width: number, height: number) =>
  svg(`width="${width}" height="${height}"`, "");

const PAGES = [
  { path: "/svg-to-png/", ext: ".png", format: "png" as const },
  {
    path: "/svg-to-jpg/",
    ext: ".jpg",
    format: "jpeg" as const,
    quality: 92,
  },
];

for (const { path, ext, format, quality } of PAGES)
  describeConverter({
    path,
    file: {
      name: "logo.final.svg",
      mimeType: "image/svg+xml",
      buffer: async () => twoTone,
    },
    saves: `logo.final${ext}`,
    format,
    zipName: `${path.slice(1, -1)}.zip`,
    ext: ".svg",
    outExt: ext,
    quality,
  });

const drop = (page: Page, ...files: Buffer[]) =>
  dropFiles(
    page,
    files.map((bytes, i) => ({ name: `drawing-${i + 1}.svg`, bytes })),
  );

const pick = (page: Page, size: string) =>
  page.getByRole("button", { name: size, exact: true }).click();

/** Convert what's chosen, and save the first result. */
async function convert(page: Page): Promise<Buffer> {
  await page.locator("#convert-btn").click();
  await expect(page.locator("#state-done")).toBeVisible();
  return Buffer.from(
    await downloadBytes(await save(page, "#download-all-btn")),
  );
}

async function dimensions(image: Buffer) {
  const { width, height } = await sharp(image).metadata();
  return [width, height];
}

async function pixel(image: Buffer, left: number, top: number) {
  const data = await sharp(image)
    .ensureAlpha()
    .extract({ left, top, width: 1, height: 1 })
    .raw()
    .toBuffer();
  return [...data];
}

for (const { path, format } of PAGES) {
  test.describe(path, () => {
    test("each size gives the dimensions it shows", async ({ page }) => {
      await openConverter(page, path);
      const shown = page.locator("#output-val");
      const canvas = page.locator("#input-preview canvas");
      for (const [size, width, height] of [
        ["1×", 40, 20],
        ["2×", 80, 40],
        ["4×", 160, 80],
        ["Custom", 1024, 512],
      ] as const) {
        await drop(page, halfClear('width="40" height="20"'));
        await pick(page, size);
        await expect(page.getByRole("button", { name: size })).toHaveAttribute(
          "aria-pressed",
          "true",
        );
        await expect(shown).toHaveText(`${width} × ${height} px`);
        await expect(canvas).toHaveAccessibleName(
          new RegExp(`at ${width} by ${height} pixels`),
        );
        const out = await convert(page);
        expect(await dimensions(out)).toEqual([width, height]);
        // The drawing grew with the picture: red up to the middle.
        expect((await pixel(out, width / 2 - 4, height - 2))[0]).toBeGreaterThan(
          240,
        );
        await page.locator("#convert-another-btn").click();
      }

      // The size is kept, and a typed width is followed as it changes.
      await drop(page, halfClear('width="40" height="20"'));
      await expect(shown).toHaveText("1024 × 512 px");
      await page.getByLabel("Output width in pixels").fill("300");
      await expect(shown).toHaveText("300 × 150 px");
      expect(await dimensions(await convert(page))).toEqual([300, 150]);
    });

    test("a missing size comes from the viewBox, or is 512", async ({
      page,
    }) => {
      await openConverter(page, path);
      for (const [attributes, width, height] of [
        ['viewBox="0 0 40 20"', 40, 20],
        ['viewBox="0,0,40,20" width="100%" height="100%"', 40, 20],
        ['viewBox="0 0 40 20" width="80px" height="40px"', 80, 40],
        ["", 512, 512],
      ] as const) {
        await drop(page, halfClear(attributes));
        await expect(page.locator("#output-val")).toHaveText(
          `${width} × ${height} px`,
        );
        expect(await dimensions(await convert(page))).toEqual([width, height]);
        await page.locator("#convert-another-btn").click();
      }
    });

    test("a size in inches, millimetres or points is the size it says", async ({
      page,
    }) => {
      await openConverter(page, path);
      for (const [attributes, width, height] of [
        ['width="2in" height="1in"', 192, 96],
        ['width="50.8mm" height="2.54cm"', 192, 96],
        ['width="144pt" height="6pc" viewBox="0 0 192 96"', 192, 96],
        // Relative to a font size this page can't know, so the viewBox decides.
        ['width="10em" height="5em" viewBox="0 0 40 20"', 40, 20],
      ] as const) {
        await drop(
          page,
          svg(attributes, '<rect width="100%" height="100%" fill="#f00"/>'),
        );
        await expect(page.locator("#output-val")).toHaveText(
          `${width} × ${height} px`,
        );
        const out = await convert(page);
        expect(await dimensions(out)).toEqual([width, height]);
        await page.locator("#convert-another-btn").click();
      }

      // With no viewBox the whole drawing is there, not its top left corner.
      await drop(
        page,
        svg(
          'width="2in" height="1in"',
          '<rect width="192" height="96" fill="#00f"/><rect width="96" height="96" fill="#f00"/>',
        ),
      );
      const out = await convert(page);
      expect((await pixel(out, 90, 48))[0]).toBeGreaterThan(240);
      expect((await pixel(out, 102, 48))[2]).toBeGreaterThan(240);
    });

    test("clear areas stay clear in a PNG and are filled in a JPG", async ({
      page,
    }) => {
      await openConverter(page, path);
      const right = async () => {
        await drop(page, halfClear('width="40" height="20"'));
        return pixel(await convert(page), 34, 10);
      };
      if (format === "png") {
        expect(await right()).toEqual([0, 0, 0, 0]);
        return;
      }
      for (const channel of await right()) expect(channel).toBeGreaterThan(250);

      await page.locator("#convert-another-btn").click();
      await drop(page, halfClear('width="40" height="20"'));
      await page.locator("#bg-color").fill("#00ff00");
      // The preview shows it too.
      await expect
        .poll(() =>
          page
            .locator("#input-preview canvas")
            .evaluate((c: HTMLCanvasElement) => [
              ...c.getContext("2d")!.getImageData(34, 10, 1, 1).data,
            ]),
        )
        .toEqual([0, 255, 0, 255]);
      const [r, g, b] = await pixel(await convert(page), 34, 10);
      expect(g).toBeGreaterThan(240);
      expect(Math.max(r, b)).toBeLessThan(20);
    });

    test("an SVG that links elsewhere fetches nothing", async ({ page }) => {
      const hits: string[] = [];
      const server = createServer((request, response) => {
        hits.push(request.url!);
        response.setHeader("Access-Control-Allow-Origin", "*").end();
      });
      await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
      const outside = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      try {
        await openConverter(page, path);
        const linked = Buffer.concat([
          Buffer.from(
            `<?xml-stylesheet type="text/css" href="${outside}/pi.css"?><!DOCTYPE svg SYSTEM "${outside}/svg.dtd">`,
          ),
          svg(
            'width="40" height="20"',
            `<style>@import url(${outside}/import.css);
              @font-face { font-family: Far; src: url(${outside}/far.woff2) }
              text { font-family: Far } rect { fill: url(${outside}/paint.svg#p) }</style>
            <image href="${outside}/a.png" width="20" height="20"/>
            <image xlink:href="${outside}/b.png" width="20" height="20"/>
            <use href="${outside}/shapes.svg#a"/>
            <rect width="5" height="5"/><text y="15">Hello</text>
            <script href="${outside}/script.js"/>
            <script>fetch("${outside}/ran"); new Image().src = "${outside}/ran2"</script>
            <foreignObject width="20" height="20"><img xmlns="http://www.w3.org/1999/xhtml" src="${outside}/html.png" onerror="fetch('${outside}/onerror')"/></foreignObject>`,
          ),
        ]);
        await drop(page, linked);
        await expect(page.locator("#output-val")).toHaveText("40 × 20 px");
        expect(await dimensions(await convert(page))).toEqual([40, 20]);
        await page.waitForTimeout(300);
        expect(hits).toEqual([]);

        // And the server would have heard: a request the page does make lands.
        await page.evaluate((url) => fetch(url), `${outside}/control`);
        expect(hits).toEqual(["/control"]);
      } finally {
        server.close();
      }
    });

    test("an SVG holding HTML text converts", async ({ page }) => {
      await openConverter(page, path);
      await drop(
        page,
        svg(
          'width="40" height="20"',
          '<foreignObject width="40" height="20"><div xmlns="http://www.w3.org/1999/xhtml" style="background:#f00;height:20px"></div></foreignObject>',
        ),
      );
      expect((await pixel(await convert(page), 20, 10))[0]).toBeGreaterThan(240);
    });

    test("the limits shown are the ones enforced", async ({ page }) => {
      await openConverter(page, path);
      await expect(page.locator("#dz-hint")).toHaveText(
        "Accepts .svg · up to 10 files, 50 MB each · output up to 16,384 px a side",
      );
      const button = page.locator("#convert-btn");
      const note = page.locator("#size-note");

      // The longest side allowed, across and down, then one pixel more.
      for (const [width, height] of [
        [MAX, 8],
        [8, MAX],
      ]) {
        await drop(page, blank(width, height));
        expect(await dimensions(await convert(page))).toEqual([width, height]);
        await page.locator("#convert-another-btn").click();
      }
      for (const [width, height] of [
        [MAX + 1, 8],
        [8, MAX + 1],
      ]) {
        await drop(page, blank(width, height));
        await expect(note).toContainText("over the limit of 16,384 px a side");
        await expect(button).toBeDisabled();
        await page.locator("#filelist button").click();
      }

      // The limit is on the output, so a smaller size clears it.
      await drop(page, blank(MAX / 2 + 1, 8));
      await expect(button).toBeEnabled();
      await pick(page, "2×");
      await expect(button).toBeDisabled();
      await pick(page, "1×");
      await expect(button).toBeEnabled();
      await expect(note).toBeHidden();

      await pick(page, "Custom");
      const width = page.getByLabel("Output width in pixels");
      for (const bad of ["", "0", "-5", String(MAX + 1)]) {
        await width.fill(bad);
        await expect(note).toHaveText("Enter a width from 1 to 16,384 px.");
        await expect(button).toBeDisabled();
      }
      await width.fill(String(MAX));
      await expect(button).toBeEnabled();
      expect(await dimensions(await convert(page))).toEqual([MAX, 16]);

      // 50 MB exactly is let in; the shared tests cover one byte more.
      await page.locator("#convert-another-btn").click();
      await dropFiles(page, [{ name: "big.svg", size: 50 * 1024 * 1024 }]);
      await expect(page.locator("#filelist .file-sub")).toHaveText("50.0 MB");
    });

    test("a later file over the limit is named, and the rest go on", async ({
      page,
    }) => {
      await openConverter(page, path);
      await drop(page, blank(40, 20), blank(5000, 8));
      await pick(page, "4×");
      await page.locator("#convert-btn").click();
      await expect(page.locator("#err-title")).toHaveText(
        "Couldn't convert drawing-2.svg",
      );
      await expect(page.locator("#err-message")).toContainText(
        "The limit is 16,384 px a side",
      );
      await page.locator("#remove-continue-btn").click();
      expect(await dimensions(await convert(page))).toEqual([160, 80]);
    });

    test("the preview follows the first file", async ({ page }) => {
      await openConverter(page, path);
      await drop(page, Buffer.from("broken"), blank(3000, 1500));
      const shown = page.locator("#output-val");
      await expect(page.locator("#input-preview")).toBeHidden();
      await page.getByRole("button", { name: "Remove drawing-1.svg" }).click();
      await expect(shown).toHaveText("3000 × 1500 px");
      // Drawn small, however large the output is.
      const canvas = page.locator("#input-preview canvas");
      await expect(canvas).toHaveAttribute("width", "1000");
      await page.locator("#filelist button").click();
      await expect(shown).toHaveText("");
    });

    test("one file converts with the network gone, and a ZIP doesn't", async ({
      page,
    }) => {
      await openConverter(page, path);
      await page.waitForLoadState("networkidle");
      await page.route(/^https?:/, (r) => r.abort());
      await drop(page, twoTone);
      expect(await dimensions(await convert(page))).toEqual([96, 64]);
      await page.locator("#convert-another-btn").click();

      await drop(page, twoTone, twoTone);
      await page.locator("#convert-btn").click();
      await page.locator("#download-all-btn").click();
      await expect(page.locator("#save-note")).toContainText(
        "Your converted files are still here",
      );
    });

    test("structured data says what the page says", async ({ page }) => {
      await page.goto(path);
      await expectStructuredDataMatches(page);
    });
  });
}
