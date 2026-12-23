// The converters that read or write JPEG XL. Both directions are WASM, so they
// behave the same in browsers that can and can't show a .jxl themselves.

import { expect, test } from "@playwright/test";
import sharp from "sharp";
import { convertTo, describeNetwork } from "./codec-suite";
import {
  cutOut,
  detailed,
  halves,
  jxlToPng,
  makeJxl,
  rawPixels,
} from "./codec-fixtures";
import {
  describeConverter,
  openConverter,
  twoTone,
  type ConverterCase,
} from "./converter-suite";

const reads = {
  name: "sky.jxl",
  mimeType: "image/jxl",
  buffer: () => makeJxl(twoTone()),
};

/** Every colour channel different everywhere, so nothing can hide. */
const busy = () => {
  const data = Buffer.alloc(96 * 64 * 3);
  for (let i = 0; i < data.length; i++) data[i] = (i * 7919) % 251;
  return sharp(data, { raw: { width: 96, height: 64, channels: 3 } });
};

const PAGES: ConverterCase[] = [
  {
    path: "/jxl-to-jpg/",
    file: reads,
    saves: "sky.jpg",
    format: "jpeg",
    zipName: "jxl-to-jpg.zip",
    ext: ".jxl",
    outExt: ".jpg",
    quality: 92,
    codec: "jxl_dec",
  },
  {
    path: "/jxl-to-png/",
    file: reads,
    saves: "sky.png",
    format: "png",
    zipName: "jxl-to-png.zip",
    ext: ".jxl",
    outExt: ".png",
    codec: "jxl_dec",
  },
  ...(
    [
      ["jpg", "beach.jpg", "image/jpeg", () => detailed().jpeg().toBuffer()],
      ["png", "logo.png", "image/png", () => detailed().png().toBuffer()],
    ] as const
  ).map(
    ([from, name, mimeType, buffer]): ConverterCase => ({
      path: `/${from}-to-jxl/`,
      file: { name, mimeType, buffer },
      saves: name.replace(/\w+$/, "jxl"),
      format: "png",
      read: jxlToPng,
      zipName: `${from}-to-jxl.zip`,
      ext: `.${from}`,
      outExt: ".jxl",
      quality: 75,
      codec: "jxl_enc",
    }),
  ),
];
for (const c of PAGES) {
  describeConverter(c);
  describeNetwork(c);
}

test("PNG to JXL keeps transparency, on its own quality scale", async ({
  page,
}) => {
  await openConverter(page, "/png-to-jxl/");
  const slider = page.locator("#quality-slider");
  await expect(slider).toHaveAttribute("min", "40");
  await expect(slider).toHaveAttribute("max", "95");
  const buffer = await cutOut().png().toBuffer();
  const out = await convertTo(page, [
    { name: "a.png", mimeType: "image/png", buffer },
  ]);
  await expect(page.locator("#quality-val")).toHaveText("75");
  await expect(page.locator("#done-sub")).toContainText("Saved as JPEG XL");
  const [clear, red] = await halves(await jxlToPng(out));
  expect(clear[3]).toBeLessThan(5);
  expect(red[3]).toBeGreaterThan(250);
  expect(red[0]).toBeGreaterThan(red[2] + 80);
});

test("an 8-bit JXL becomes a PNG with exactly the same pixels", async ({
  page,
}) => {
  await openConverter(page, "/jxl-to-png/");
  const out = await convertTo(page, [
    { name: "a.jxl", mimeType: "image/jxl", buffer: await makeJxl(busy()) },
  ]);
  const got = await rawPixels(sharp(out));
  const wanted = await rawPixels(busy());
  expect([got.width, got.height]).toEqual([96, 64]);
  expect(Buffer.compare(Buffer.from(got.data), Buffer.from(wanted.data))).toBe(
    0,
  );
});

test("JXL to PNG keeps transparency", async ({ page }) => {
  await openConverter(page, "/jxl-to-png/");
  const out = await convertTo(page, [
    { name: "a.jxl", mimeType: "image/jxl", buffer: await makeJxl(cutOut()) },
  ]);
  const [clear, red] = await halves(out);
  expect(clear[3]).toBe(0);
  expect(red).toEqual([200, 40, 40, 255]);
});

test("JXL to JPG fills clear areas with the chosen colour", async ({
  page,
}) => {
  await openConverter(page, "/jxl-to-jpg/");
  const files = [
    { name: "a.jxl", mimeType: "image/jxl", buffer: await makeJxl(cutOut()) },
  ];
  const [white] = await halves(await convertTo(page, files));
  expect(Math.min(...white)).toBeGreaterThan(245);

  await page.locator("#convert-another-btn").click();
  await page.locator("#file-input").setInputFiles(files);
  await page.locator("#bg-color").fill("#0000ff");
  const [blue, red] = await halves(await convertTo(page, files));
  expect(blue[2]).toBeGreaterThan(230);
  expect(blue[0]).toBeLessThan(30);
  expect(red[0]).toBeGreaterThan(red[2] + 80);
});

test("a JXL cut short is reported, and the next file still converts", async ({
  page,
}) => {
  await openConverter(page, "/jxl-to-png/");
  const good = await makeJxl(busy());
  await page.locator("#file-input").setInputFiles([
    {
      name: "short.jxl",
      mimeType: "image/jxl",
      buffer: good.subarray(0, good.length >> 1),
    },
    { name: "good.jxl", mimeType: "image/jxl", buffer: good },
  ]);
  await page.locator("#convert-btn").click();
  await expect(page.locator("#err-title")).toContainText("short.jxl");
  await expect(page.locator("#err-message")).toContainText(
    "isn't a valid JPEG XL (.jxl) file",
  );
  await page.locator("#remove-continue-btn").click();
  await page.locator("#convert-btn").click();
  await expect(page.locator("#results-list .file-name")).toHaveText("good.png");
});
