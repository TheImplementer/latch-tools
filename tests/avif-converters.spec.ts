// The converters that read or write AVIF. Reading is the browser's own work,
// writing is a WASM encoder that arrives with the first conversion.

import { expect, test } from "@playwright/test";
import sharp from "sharp";
import { convertTo, describeNetwork } from "./codec-suite";
import { cutOut, detailed, halves, tenBitAvif } from "./codec-fixtures";
import {
  describeConverter,
  openConverter,
  twoTone,
  type ConverterCase,
} from "./converter-suite";

const avif = () => twoTone().avif({ quality: 80 }).toBuffer();
const reads = { name: "sky.avif", mimeType: "image/avif", buffer: avif };

const PAGES: ConverterCase[] = [
  {
    path: "/avif-to-jpg/",
    file: reads,
    saves: "sky.jpg",
    format: "jpeg",
    zipName: "avif-to-jpg.zip",
    ext: ".avif",
    outExt: ".jpg",
    quality: 92,
  },
  {
    path: "/avif-to-png/",
    file: reads,
    saves: "sky.png",
    format: "png",
    zipName: "avif-to-png.zip",
    ext: ".avif",
    outExt: ".png",
  },
  ...(
    [
      ["jpg", "beach.jpg", "image/jpeg", () => detailed().jpeg().toBuffer()],
      ["png", "logo.png", "image/png", () => detailed().png().toBuffer()],
      ["webp", "photo.webp", "image/webp", () => detailed().webp().toBuffer()],
    ] as const
  ).map(
    ([from, name, mimeType, buffer]): ConverterCase => ({
      path: `/${from}-to-avif/`,
      file: { name, mimeType, buffer },
      saves: name.replace(/\w+$/, "avif"),
      format: "avif",
      zipName: `${from}-to-avif.zip`,
      ext: `.${from}`,
      outExt: ".avif",
      quality: 60,
      codec: "avif_enc",
    }),
  ),
];
for (const c of PAGES) {
  describeConverter(c);
  describeNetwork(c);
}

for (const [from, mimeType] of [
  ["png", "image/png"],
  ["webp", "image/webp"],
] as const) {
  test(`${from} to AVIF keeps transparency, in real AVIF bytes`, async ({
    page,
  }) => {
    await openConverter(page, `/${from}-to-avif/`);
    const slider = page.locator("#quality-slider");
    await expect(slider).toHaveAttribute("min", "30");
    await expect(slider).toHaveAttribute("max", "90");

    const buffer = await cutOut()[from]().toBuffer();
    const out = await convertTo(page, [
      { name: `a.${from}`, mimeType, buffer },
    ]);
    // The scale isn't a percentage, so it doesn't wear a % sign.
    await expect(page.locator("#quality-val")).toHaveText("60");
    expect(out.toString("latin1", 4, 12)).toBe("ftypavif");
    const [clear, red] = await halves(out);
    expect(clear[3]).toBeLessThan(5);
    expect(red[3]).toBeGreaterThan(250);
    expect(red[0]).toBeGreaterThan(red[2] + 80);
  });
}

test("AVIF to PNG keeps transparency", async ({ page }) => {
  await openConverter(page, "/avif-to-png/");
  const buffer = await cutOut().avif({ quality: 80 }).toBuffer();
  const [clear, red] = await halves(
    await convertTo(page, [{ name: "a.avif", mimeType: "image/avif", buffer }]),
  );
  expect(clear[3]).toBeLessThan(5);
  expect(red[3]).toBeGreaterThan(250);
  await expect(page.locator("#done-sub")).toContainText("Saved as PNG");
});

test("AVIF to JPG fills clear areas with the chosen colour", async ({
  page,
}) => {
  await openConverter(page, "/avif-to-jpg/");
  const buffer = await cutOut().avif({ quality: 80 }).toBuffer();
  const files = [{ name: "a.avif", mimeType: "image/avif", buffer }];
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

test("a 10-bit AVIF becomes an 8-bit PNG, as the page says", async ({
  page,
}) => {
  const buffer = await tenBitAvif(96, 64, [800, 160, 160]);
  expect((await sharp(buffer).metadata()).bitsPerSample).toBe(10);
  await openConverter(page, "/avif-to-png/");
  const out = await convertTo(page, [
    { name: "a.avif", mimeType: "image/avif", buffer },
  ]);
  expect((await sharp(out).metadata()).depth).toBe("uchar");
  const [[r, g, b]] = await halves(out);
  expect(Math.abs(r - 200)).toBeLessThan(6);
  expect(Math.abs(g - 40)).toBeLessThan(6);
  expect(Math.abs(b - 40)).toBeLessThan(6);
});

test("an AVIF that won't open mentions an old browser too", async ({
  page,
}) => {
  for (const path of ["/avif-to-jpg/", "/avif-to-png/"]) {
    await openConverter(page, path);
    await page.locator("#file-input").setInputFiles({
      name: "a.avif",
      mimeType: "image/avif",
      buffer: Buffer.from("not an image"),
    });
    await page.locator("#convert-btn").click();
    await expect(page.locator("#err-message")).toContainText(
      "your browser may be too old to open AVIF",
    );
  }
});
