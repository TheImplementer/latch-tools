// /extract-images-from-pdf/: a PDF goes in, its images come out as files. The
// files are what matters, so they are read with libvips (through sharp) and
// compared with the pixels the fixtures were built from.

import { expect, test, type Page } from "@playwright/test";
import { deflateSync } from "node:zlib";
import JSZip from "jszip";
import { PDFName, PDFNumber } from "pdf-lib";
import sharp from "sharp";
import { encryptWithQpdf, makeTextPdf } from "./fixtures";
import { downloadBytes, openTool, watchOrigins } from "./helpers";
import { PdfBuilder, pattern, quarters, type Raw } from "./image-pdf-fixtures";
import { exifBlock, short } from "./photo-fixtures";

const PATH = "/extract-images-from-pdf/";
const el = (page: Page, name: string) => page.locator(`[data-el="${name}"]`);

async function choose(page: Page, buffer: Buffer | Uint8Array, name = "report.pdf") {
  await el(page, "file-input").setInputFiles({
    name,
    mimeType: "application/pdf",
    buffer: Buffer.from(buffer),
  });
}

async function extract(page: Page, buffer: Buffer | Uint8Array, name?: string) {
  await choose(page, buffer, name);
  await el(page, "apply-btn").click();
  await expect(page.locator('[data-panel="done"]')).toBeVisible({ timeout: 60_000 });
}

/** Everything that was found, by file name, whatever was ticked. */
async function files(page: Page): Promise<{ name: string; bytes: Buffer }[]> {
  await el(page, "img-all").click();
  const waiting = page.waitForEvent("download");
  await el(page, "download-btn").click();
  const d = await waiting;
  const bytes = Buffer.from(await downloadBytes(d));
  if (!d.suggestedFilename().endsWith(".zip")) return [{ name: d.suggestedFilename(), bytes }];
  const zip = await JSZip.loadAsync(bytes);
  return Promise.all(
    Object.values(zip.files).map(async (f) => ({ name: f.name, bytes: await f.async("nodebuffer") })),
  );
}

async function one(page: Page, pdf: Buffer) {
  await openTool(page, PATH);
  await extract(page, pdf);
  const all = await files(page);
  expect(all).toHaveLength(1);
  return all[0];
}

async function rgba(input: Buffer) {
  const { data, info } = await sharp(input).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
}

/** The largest difference in any channel between a file and known pixels. */
async function worst(file: Buffer, want: Raw, channels: number) {
  const got = await rgba(file);
  expect([got.width, got.height]).toEqual([want.width, want.height]);
  let max = 0;
  for (let i = 0; i < want.width * want.height; i++)
    for (let c = 0; c < 3; c++)
      max = Math.max(max, Math.abs(got.data[i * 4 + c] - want.data[i * channels + (channels < 3 ? 0 : c)]));
  return max;
}

/** What each quarter looks like, read left to right, top to bottom. */
async function quarterColours(file: Buffer) {
  // rotate() with no angle applies the Exif orientation, as any viewer would.
  const { data, info } = await sharp(file).rotate().removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const at = (fx: number, fy: number) => {
    const i = (Math.floor(info.height * fy) * info.width + Math.floor(info.width * fx)) * info.channels;
    const [r, g, b] = data.subarray(i, i + 3);
    return r > 150 && g > 150 && b > 150 ? "W" : r > 150 ? "R" : g > 150 ? "G" : b > 150 ? "B" : "?";
  };
  return at(0.25, 0.25) + at(0.75, 0.25) + at(0.25, 0.75) + at(0.75, 0.75);
}

test("a stored JPG comes out byte for byte", async ({ page, baseURL }) => {
  const origins = watchOrigins(page, baseURL!);
  const photo = await sharp(pattern(300, 200).data, { raw: { width: 300, height: 200, channels: 3 } })
    .jpeg({ quality: 80 })
    .toBuffer();
  const pdf = await PdfBuilder.create();
  pdf.show(await pdf.jpeg(photo));
  const out = await one(page, await pdf.save());
  expect(out.name).toBe("report-page-1-image-1.jpg");
  expect(out.bytes.equals(photo)).toBe(true);
  origins.assertNoneOffOrigin();
});

test("pixel data comes out exact: RGB, grey and palette", async ({ page }) => {
  const rgb = pattern(61, 47);
  const grey = pattern(50, 33, 1);
  const palette = Buffer.from([10, 20, 30, 250, 100, 0, 0, 90, 200, 255, 255, 255]);
  const index = Buffer.from(Array.from({ length: 40 * 20 }, (_, i) => (i * 3 + (i >> 4)) % 4));
  const pdf = await PdfBuilder.create();
  const { context } = pdf.doc;
  const indexed = context.obj(["Indexed", "DeviceRGB", 3, context.obj({})]) as never as import("pdf-lib").PDFArray;
  indexed.set(3, pdf.stream({}, palette));
  pdf.show(pdf.flate(rgb, "DeviceRGB"));
  pdf.show(pdf.flate(grey, "DeviceGray"));
  pdf.show(pdf.flate({ data: index, width: 40, height: 20 }, indexed));

  await openTool(page, PATH);
  await extract(page, await pdf.save());
  const out = await files(page);
  expect(out.map((f) => f.name)).toEqual([1, 2, 3].map((n) => `report-page-${n}-image-1.png`));
  expect(await worst(out[0].bytes, rgb, 3)).toBe(0);
  expect(await worst(out[1].bytes, grey, 1)).toBe(0);
  const expanded = Buffer.from([...index].flatMap((i) => [...palette.subarray(i * 3, i * 3 + 3)]));
  expect(await worst(out[2].bytes, { data: expanded, width: 40, height: 20 }, 3)).toBe(0);
});

test("black-and-white scans stay exact, and small", async ({ page }) => {
  // One bit per pixel, 203 wide so that the last byte of a row is part-used.
  const [w, h] = [203, 90];
  const row = Math.ceil(w / 8);
  const bits = Buffer.from(Array.from({ length: row * h }, (_, i) => (i * 73 + (i >> 3) * 11) & 255));
  const want = Buffer.alloc(w * h);
  for (let i = 0; i < w * h; i++)
    want[i] = bits[Math.floor(i / w) * row + ((i % w) >> 3)] & (0x80 >> (i % w & 7)) ? 255 : 0;
  const pdf = await PdfBuilder.create();
  const raw = { data: bits, width: w, height: h };
  pdf.show(pdf.flate(raw, "DeviceGray", { BitsPerComponent: 1 }));
  // The same bits as a stencil: 0 is where the ink goes, so they look the same.
  const stencil = pdf.image(
    { Width: w, Height: h, ImageMask: true, BitsPerComponent: 1, Filter: "FlateDecode" },
    deflateSync(bits),
  );
  pdf.show(stencil);
  const out = await one(page, await pdf.save());
  expect(await worst(out.bytes, { data: want, width: w, height: h }, 1)).toBe(0);
  const meta = await sharp(out.bytes).metadata();
  expect(meta.channels).toBe(1);
  expect(out.bytes.readUInt8(24)).toBe(1); // bit depth, in the header
  await expect(el(page, "img-grid").locator("li")).toContainText("Pages 1 and 2");
});

test("transparency is kept, at the size of whichever part is finer", async ({ page }) => {
  const mask = pattern(90, 60, 1);
  const pdf = await PdfBuilder.create();
  const soft = pdf.flate(mask, "DeviceGray");
  pdf.show(
    pdf.flate({ data: Buffer.from([200, 30, 60]), width: 1, height: 1 }, "DeviceRGB", { SMask: soft }),
  );
  const out = await one(page, await pdf.save());
  const got = await rgba(out.bytes);
  expect([got.width, got.height]).toEqual([90, 60]);
  for (let i = 0; i < 90 * 60; i++) {
    expect(got.data[i * 4 + 3]).toBe(mask.data[i]);
    if (mask.data[i] > 200) expect(Math.abs(got.data[i * 4] - 200)).toBeLessThan(3);
  }
});

test("a mask that hides nothing doesn't cost the original JPG", async ({ page }) => {
  const photo = await quarters();
  const pdf = await PdfBuilder.create();
  const solid = pdf.flate({ data: Buffer.alloc(120 * 80, 255), width: 120, height: 80 }, "DeviceGray");
  pdf.show(await pdf.jpeg(photo, "DeviceRGB", { SMask: solid }));
  expect((await one(page, await pdf.save())).bytes.equals(photo)).toBe(true);
});

test("JPGs come out the way up the page shows them, without recompressing", async ({ page }) => {
  const photo = await quarters();
  // The same picture, but the camera says to turn it. A PDF reader ignores
  // that, so the file has to stop saying it.
  const exif = Buffer.concat([
    Buffer.from("Exif\0\0"),
    exifBlock({ ifd0: { 0x0112: short(6) } }),
  ]);
  const head = Buffer.from([0xff, 0xe1, 0, 0]);
  head.writeUInt16BE(exif.length + 2, 2);
  const turned = Buffer.concat([photo.subarray(0, 2), head, exif, photo.subarray(2)]);

  const pdf = await PdfBuilder.create();
  const at = [
    ["200 0 0 150 50 50", 0, "RGBW"],
    ["-200 0 0 150 250 50", 0, "GRWB"],
    ["200 0 0 -150 50 200", 0, "BWRG"],
    ["-200 0 0 -150 250 200", 0, "WBGR"],
    ["200 0 0 150 50 50", 90, "BRWG"],
    ["200 0 0 150 50 50", 270, "GWRB"],
    ["0 150 200 0 50 50", 0, "WGBR"],
    ["0 -150 -200 0 250 200", 0, "RBGW"],
  ] as const;
  // Different sizes, so that no two files are the same and get merged.
  for (const [i, [matrix, rotate]] of at.entries()) {
    const p = pdf.show(await pdf.jpeg(await quarters(120 + i * 4, 80)), matrix);
    if (rotate) p.node.set(PDFName.of("Rotate"), PDFNumber.of(rotate));
  }
  pdf.show(await pdf.jpeg(turned));
  // And one with transparency, which has to be turned as pixels instead.
  const clear = Buffer.from(await quarters(60, 40));
  const half = pdf.flate({ data: Buffer.alloc(60 * 40, 128), width: 60, height: 40 }, "DeviceGray");
  const p = pdf.show(await pdf.jpeg(clear, "DeviceRGB", { SMask: half }));
  p.node.set(PDFName.of("Rotate"), PDFNumber.of(90));

  await openTool(page, PATH);
  await extract(page, await pdf.save());
  const out = await files(page);
  expect(out).toHaveLength(10);
  for (const [i, [, , want]] of at.entries())
    expect(await quarterColours(out[i].bytes), `page ${i + 1}`).toBe(want);
  expect(await quarterColours(out[8].bytes)).toBe("RGBW");
  expect(out[9].name).toMatch(/\.png$/);
  expect(await quarterColours(out[9].bytes)).toBe("BRWG");
  expect((await sharp(out[9].bytes).metadata()).width).toBe(40);
  // The picture data itself is the stored one.
  const sideways = await quarters(120 + 4 * 4, 80);
  expect(out[4].bytes.includes(sideways.subarray(20))).toBe(true);
});

test("CMYK becomes a PNG, and a colour profile travels with its JPG", async ({ page }) => {
  const flat = (r: number, g: number, b: number) =>
    sharp({ create: { width: 40, height: 30, channels: 3, background: { r, g, b } } });
  const pdf = await PdfBuilder.create();
  // One flat ink: full magenta, nothing else.
  const ink = { data: Buffer.from(Array(40 * 30).fill([0, 255, 0, 0]).flat()), width: 40, height: 30 };
  pdf.show(pdf.flate(ink, "DeviceCMYK"));
  const icc = (await sharp(await flat(200, 60, 60).withIccProfile("p3").jpeg().toBuffer()).metadata()).icc!;
  const bare = await flat(200, 60, 60).jpeg().toBuffer();
  const space = pdf.doc.context.obj(["ICCBased"]) as never as import("pdf-lib").PDFArray;
  space.push(pdf.stream({ N: 3 }, icc));
  pdf.show(await pdf.jpeg(bare, space));

  await openTool(page, PATH);
  await extract(page, await pdf.save());
  const out = await files(page);
  const [r, g, b] = (await rgba(out[0].bytes)).data;
  expect(out[0].name).toMatch(/\.png$/);
  expect(r).toBeGreaterThan(200);
  expect(g).toBeLessThan(60);
  expect(b).toBeGreaterThan(80);
  expect(out[1].name).toMatch(/\.jpg$/);
  expect((await sharp(out[1].bytes).metadata()).icc!.equals(icc)).toBe(true);
  expect(out[1].bytes.subarray(-bare.length + 20).equals(bare.subarray(20))).toBe(true);
});

test("finds images in forms, patterns, stamps and inline data, and skips unused ones", async ({ page }) => {
  const pdf = await PdfBuilder.create();
  const make = (w: number) => pdf.flate(pattern(w, 40), "DeviceRGB");
  const { context } = pdf.doc;
  const box = [0, 0, 100, 100];
  const inForm = pdf.stream(
    { Type: "XObject", Subtype: "Form", BBox: box, Resources: context.obj({ XObject: { A: make(41) } }) },
    Buffer.from("q 90 0 0 90 0 0 cm /A Do Q"),
  );
  const tile = pdf.stream(
    {
      Type: "Pattern", PatternType: 1, PaintType: 1, TilingType: 1, BBox: box, XStep: 100, YStep: 100,
      Resources: context.obj({ XObject: { B: make(42) } }),
    },
    Buffer.from("q 90 0 0 90 0 0 cm /B Do Q"),
  );
  // "EI" with spaces round it, inside the pixels, where a careless reader stops.
  const raw = pattern(43, 40);
  raw.data.write(" EI \x01\x02", 300, "latin1");
  const content = Buffer.concat([
    Buffer.from("q 1 0 0 1 10 10 cm /F Do Q /Pattern cs /P scn 0 0 50 50 re f (text /X Do) Tj % /X Do\nq 90 0 0 90 0 0 cm BI /W 43 /H 40 /CS /RGB /BPC 8 ID "),
    raw.data,
    Buffer.from("\nEI Q q 10 0 0 10 0 0 cm /Twice Do /Twice Do Q"),
  ]);
  const twice = make(44);
  const p = pdf.page(content, {
    XObject: { F: inForm, X: make(99), Twice: twice },
    Pattern: { P: tile },
  });
  const look = pdf.stream(
    { Type: "XObject", Subtype: "Form", BBox: box, Resources: context.obj({ XObject: { S: make(45) } }) },
    Buffer.from("90 0 0 90 0 0 cm /S Do"),
  );
  p.node.set(
    PDFName.of("Annots"),
    context.obj([{ Type: "Annot", Subtype: "Stamp", Rect: box, AP: { N: look } }]),
  );
  // The same image again on page 2, and a second stored copy of it on page 3.
  pdf.show(twice);
  pdf.show(make(44));

  await openTool(page, PATH);
  await extract(page, await pdf.save());
  const out = await files(page);
  const widths = await Promise.all(out.map(async (f) => (await sharp(f.bytes).metadata()).width));
  expect(widths).toEqual([41, 42, 43, 44, 45]);
  expect(await worst(out[2].bytes, raw, 3)).toBe(0);
  await expect(el(page, "img-grid").locator("li").nth(3)).toContainText("Pages 1, 2 and 1 more");
});

test("All JPG turns everything into JPG, on white", async ({ page }) => {
  const pdf = await PdfBuilder.create();
  const clear = pdf.flate({ data: Buffer.alloc(40 * 40, 0), width: 40, height: 40 }, "DeviceGray");
  pdf.show(pdf.flate(pattern(40, 40), "DeviceRGB", { SMask: clear }));
  await openTool(page, PATH);
  await choose(page, await pdf.save());
  await page.getByRole("radio", { name: "All JPG" }).check();
  await el(page, "apply-btn").click();
  await expect(page.locator('[data-panel="done"]')).toBeVisible();
  const [f] = await files(page);
  expect(f.name).toBe("report-page-1-image-1.jpg");
  expect((await sharp(f.bytes).stats()).channels.every((c) => c.min > 250)).toBe(true);
});

test("tiny images are listed but not ticked, and one can be saved on its own", async ({ page }) => {
  const pdf = await PdfBuilder.create();
  const a = pdf.flate(pattern(80, 60), "DeviceRGB");
  const dot = pdf.flate(pattern(8, 8), "DeviceRGB");
  pdf.page("q 90 0 0 90 0 0 cm /A Do Q q 5 0 0 5 0 0 cm /D Do Q", { XObject: { A: a, D: dot } });
  await openTool(page, PATH);
  await choose(page, await pdf.save(), "My file.v2.pdf");
  await expect(el(page, "file-sub")).toContainText("1 page · 2 images");
  await el(page, "apply-btn").click();
  await expect(el(page, "img-title")).toHaveText("2 images ready");
  await expect(el(page, "img-title")).toBeFocused();
  await expect(el(page, "img-count")).toHaveText("1 of 2 selected");
  await expect(el(page, "img-notes")).toContainText("One tiny image");
  await expect(el(page, "img-download-label")).toHaveText("Download PNG");

  const waiting = page.waitForEvent("download");
  await page.getByRole("button", { name: "Save image 2" }).click();
  expect((await waiting).suggestedFilename()).toBe("My file.v2-page-1-image-2.png");

  await el(page, "img-none").click();
  await expect(el(page, "download-btn")).toBeDisabled();
  await page.getByRole("checkbox", { name: "Image 1, page 1, 80 by 60 pixels" }).check();
  await expect(el(page, "download-btn")).toBeEnabled();
  await el(page, "another-btn").click();
  await expect(page.locator('[data-panel="drop"]')).toBeVisible();
});

test("a PDF without images says so and explains", async ({ page }) => {
  await openTool(page, PATH);
  await choose(page, await makeTextPdf(1));
  await expect(el(page, "options-note")).toContainText("no images stored in this PDF");
  await expect(el(page, "apply-btn")).toBeDisabled();
});

test("a locked PDF asks for its password, then works", async ({ page }) => {
  const photo = await quarters();
  const pdf = await PdfBuilder.create();
  pdf.show(await pdf.jpeg(photo));
  const locked = await encryptWithQpdf(await pdf.save(), {
    user: "open sesame",
    owner: "boss",
  });
  await openTool(page, PATH);
  await choose(page, locked);
  await el(page, "pw-input").fill("wrong");
  await page.getByRole("button", { name: "Unlock" }).click();
  await expect(el(page, "pw-message")).toContainText("didn't work");
  await el(page, "pw-input").fill("open sesame");
  await page.getByRole("button", { name: "Unlock" }).click();
  await el(page, "apply-btn").click();
  await expect(page.locator('[data-panel="done"]')).toBeVisible();
  expect((await files(page))[0].bytes.equals(photo)).toBe(true);
});

test("not a PDF, and a damaged one", async ({ page }) => {
  await openTool(page, PATH);
  await el(page, "file-input").setInputFiles({ name: "a.txt", mimeType: "text/plain", buffer: Buffer.from("hi") });
  await expect(el(page, "err-title")).toHaveText("That isn't a PDF");
  await page.locator('[data-panel="error"] [data-el="try-another-btn"]').click();
  await choose(page, Buffer.from("not really a pdf"));
  await expect(el(page, "err-title")).toHaveText("We couldn't open that PDF");
});

test("nothing heavy loads before a file is chosen", async ({ page }) => {
  const seen: string[] = [];
  page.on("request", (r) => seen.push(r.url()));
  await openTool(page, PATH);
  expect(seen.join(" ")).not.toMatch(/pdf\.worker|jszip|qpdf|pdfImages|\.wasm/i);
});
