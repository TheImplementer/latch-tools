// /heic-to-png/, and what its page says a HEIC does and doesn't keep.

import { expect, test } from "@playwright/test";
import sharp from "sharp";
import { convertTo, describeNetwork } from "./codec-suite";
import { halves } from "./codec-fixtures";
import {
  describeConverter,
  openConverter,
  type ConverterCase,
} from "./converter-suite";
import { plainHeic } from "./heic-fixtures";
import { cutOutHeic, threeInOneHeic } from "./heic-variants";

const heicToPng: ConverterCase = {
  path: "/heic-to-png/",
  file: {
    name: "IMG_4021.HEIC",
    mimeType: "image/heic",
    buffer: async () => plainHeic(),
  },
  saves: "IMG_4021.png",
  format: "png",
  zipName: "heic-to-png.zip",
  ext: ".heic",
  outExt: ".png",
  codec: "heic2any",
};
describeConverter(heicToPng);
describeNetwork(heicToPng);

const heic = (buffer: Buffer) => [
  { name: "a.heic", mimeType: "image/heic", buffer },
];

test("the PNG is an 8-bit copy without the HEIC's Exif", async ({ page }) => {
  await openConverter(page, "/heic-to-png/");
  const out = await convertTo(page, heic(plainHeic()));
  const meta = await sharp(out).metadata();
  expect(meta.depth).toBe("uchar");
  // The HEIC's Exif says 25 dots an inch. WebKit writes an Exif block of its
  // own into every PNG, so having one proves nothing, but its value would.
  expect(meta.density).not.toBe(25);
  await expect(page.locator("#done-sub")).toContainText("Saved as PNG");
});

test("clear areas in a HEIC come out filled in, as the page says", async ({
  page,
}) => {
  await openConverter(page, "/heic-to-png/");
  const [clear, red] = await halves(await convertTo(page, heic(cutOutHeic())));
  expect(clear[3]).toBe(255);
  expect(red[3]).toBe(255);
  expect(red[0]).toBeGreaterThan(red[2] + 80);
  await expect(page.locator(".faq-a").first()).toContainText(
    "transparent areas come out filled in",
  );
});

test("a HEIC holding several pictures gives the first one", async ({
  page,
}) => {
  await openConverter(page, "/heic-to-png/");
  const [[r, g, b]] = await halves(
    await convertTo(page, heic(threeInOneHeic())),
  );
  expect(r).toBeGreaterThan(g + 80);
  expect(r).toBeGreaterThan(b + 80);
  await expect(page.locator("#results-list .filerow")).toHaveCount(1);
  await expect(page.locator(".faq")).toContainText(
    "only the first is converted",
  );
});
