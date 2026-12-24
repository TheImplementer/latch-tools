// /tiff-to-jpg/ and /tiff-to-png/, checked on the files they save. libtiff
// (through sharp) is the reference: the same TIFF is read by both, and the
// pixels have to agree. PNG carries most of the checks because it is lossless.

import { expect, test, type Page } from "@playwright/test";
import { writeFileSync } from "node:fs";
import JSZip from "jszip";
import sharp from "sharp";
import { downloadBytes, openTool, watchOrigins } from "./helpers";
import {
  buildTiff,
  FAXES,
  faxInk,
  SHORT,
  tag,
  texture,
  type PageSpec,
} from "./tiff-fixtures";

const W = 90;
const H = 61;
type Files = Record<string, Buffer>;

const pageSpec = (over: Partial<PageSpec> = {}): PageSpec => ({
  width: W,
  height: H,
  value: texture,
  photometric: 2,
  samples: 3,
  ...over,
});
const one = (over: Partial<PageSpec> = {}, big = false) =>
  buildTiff({ big, pages: [pageSpec(over)] });

const rgb = Buffer.from(
  Array.from({ length: W * H * 3 }, (_, i) =>
    texture(Math.floor(i / 3) % W, Math.floor(i / 3 / W), i % 3),
  ),
);
const plain = () => sharp(rgb, { raw: { width: W, height: H, channels: 3 } });

const w = (page: Page) => page.locator('[data-el="widget"]');
const el = (page: Page, name: string) => w(page).locator(`[data-el="${name}"]`);

async function choose(page: Page, files: Files) {
  await el(page, "file-input").setInputFiles(
    Object.entries(files).map(([name, buffer]) => ({
      name,
      mimeType: name.endsWith(".txt") ? "text/plain" : "image/tiff",
      buffer,
    })),
  );
}

/** Press Download and return the images by name, unzipped if need be. */
async function save(page: Page): Promise<Map<string, Buffer>> {
  const waiting = page.waitForEvent("download");
  await el(page, "download-btn").click();
  const download = await waiting;
  const bytes = Buffer.from(await downloadBytes(download));
  const name = download.suggestedFilename();
  if (!name.endsWith(".zip")) return new Map([[name, bytes]]);
  const out = new Map<string, Buffer>();
  for (const f of Object.values((await JSZip.loadAsync(bytes)).files))
    out.set(f.name, await f.async("nodebuffer"));
  return out;
}

async function convert(page: Page, files: Files) {
  await choose(page, files);
  await el(page, "convert-btn").click();
  await expect(el(page, "done-title")).toBeVisible({ timeout: 60_000 });
  return save(page);
}

const pixels = (b: Buffer, pageNo = 0) =>
  sharp(b, { page: pageNo })
    .autoOrient()
    .toColourspace("srgb")
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

/** Largest difference in any channel, after checking the sizes match. */
async function worst(ours: Buffer, theirs: Buffer): Promise<number> {
  const [a, b] = [await pixels(ours), await pixels(theirs)];
  expect([a.info.width, a.info.height]).toEqual([b.info.width, b.info.height]);
  let max = 0;
  for (let i = 0; i < a.data.length; i++)
    max = Math.max(max, Math.abs(a.data[i] - b.data[i]));
  return max;
}

/** Convert up to ten at a time and hold each one against libtiff. */
async function matchesLibtiff(page: Page, files: Files, tolerance = 0) {
  const all = Object.entries(files);
  for (let i = 0; i < all.length; i += 10) {
    const batch = Object.fromEntries(all.slice(i, i + 10));
    await openTool(page, "/tiff-to-png/");
    const out = await convert(page, batch);
    for (const [name, tiff] of Object.entries(batch)) {
      const png = out.get(name.replace(/\.tif$/, ".png"));
      expect(png, `${name} was converted`).toBeTruthy();
      expect(await worst(png!, tiff), name).toBeLessThanOrEqual(tolerance);
    }
  }
}

test.describe("pixels match libtiff", () => {
  test("compression, strips, tiles and predictors", async ({ page }) => {
    const files: Files = {};
    for (const compression of ["none", "lzw", "deflate", "packbits"] as const)
      for (const tile of [false, true])
        files[`${compression}-${tile ? "tiles" : "strips"}.tif`] = await plain()
          .tiff({ compression, tile, tileWidth: 32, tileHeight: 16 })
          .toBuffer();
    files["lzw-no-predictor.tif"] = await plain()
      .tiff({ compression: "lzw", predictor: "none" })
      .toBuffer();
    files["planes.tif"] = one({ planar: true, rowsPerStrip: 16 });
    files["planes-predictor.tif"] = one({
      planar: true,
      compression: 8,
      predictor: true,
    });
    await matchesLibtiff(page, files);
  });

  test("both byte orders, at 8 and 16 bits", async ({ page }) => {
    const files: Files = {};
    const deep = (x: number, y: number, s: number) =>
      (texture(x, y, s) * 257 + x * 11) & 65535;
    for (const big of [false, true]) {
      const order = big ? "MM" : "II";
      const add = (name: string, over: Partial<PageSpec>) =>
        (files[`${order}-${name}.tif`] = one(over, big));
      add("rgb8", { rowsPerStrip: 10 });
      add("rgb16", { bits: 16, value: deep });
      add("rgb16-diff", {
        bits: 16,
        value: deep,
        compression: 8,
        predictor: true,
      });
      add("grey16", { bits: 16, value: deep, samples: 1, photometric: 1 });
      add("tiles", { tile: [48, 32], compression: 8, predictor: true });
    }
    await matchesLibtiff(page, files);
  });

  test("grey and palette at every depth, black or white first", async ({
    page,
  }) => {
    const files: Files = {};
    for (const bits of [1, 2, 4, 8]) {
      const n = 1 << bits;
      const value = (x: number, y: number) => texture(x, y, 0) % n;
      const map = [0, 1, 2].flatMap((c) =>
        Array.from({ length: n }, (_, i) => ((i * (c * 50 + 37)) & 255) * 257),
      );
      const small = { bits, value, samples: 1 };
      files[`black0-${bits}.tif`] = one({ ...small, photometric: 1 });
      files[`palette-${bits}.tif`] = one({
        ...small,
        photometric: 3,
        tags: [[320, SHORT, map]],
      });
      files[`white0-${bits}.tif`] = one({ ...small, photometric: 0 });
    }
    await matchesLibtiff(page, files);
  });

  test("all eight orientations", async ({ page }) => {
    const files: Files = {};
    for (let o = 1; o <= 8; o++)
      files[`turned-${o}.tif`] = one({ tags: [tag.orientation(o)] });
    await matchesLibtiff(page, files);
  });

  test("transparency, straight and premultiplied", async ({ page }) => {
    const pre = (x: number, y: number, s: number) => {
      const a = texture(x, y, 3);
      return s === 3 ? a : Math.round((texture(x, y, s) * a) / 255);
    };
    // Straight has to be exact, faint pixels included. A canvas would lose them.
    await matchesLibtiff(page, {
      "straight.tif": one({ samples: 4, tags: [tag.extra(2)] }),
      "unlabelled.tif": one({ samples: 4, tags: [tag.extra(0)] }),
      "grey.tif": one({ samples: 2, photometric: 1, tags: [tag.extra(2)] }),
    });
    await matchesLibtiff(
      page,
      { "pre.tif": one({ samples: 4, value: pre, tags: [tag.extra(1)] }) },
      1,
    );
  });

  test("JPEG inside TIFF, whatever its channels mean", async ({ page }) => {
    const smooth = await sharp(rgb, {
      raw: { width: W, height: H, channels: 3 },
    })
      .resize(320, 240)
      .blur(12)
      .toBuffer();
    const photo = () =>
      sharp(smooth, { raw: { width: 320, height: 240, channels: 3 } });
    // The same JPEG data, declared by the TIFF to be plain RGB. A decoder that
    // guesses from the JPEG alone gets this one wrong.
    const jpeg = await photo()
      .jpeg({ quality: 95, chromaSubsampling: "4:4:4" })
      .toBuffer();
    const wrapped = (photometric: number) =>
      buildTiff({
        pages: [
          pageSpec({
            width: 320,
            height: 240,
            photometric,
            compression: 7,
            strips: [jpeg],
            tags: [[530, SHORT, [1, 1]]],
          }),
        ],
      });
    await matchesLibtiff(
      page,
      {
        "strips.tif": await photo()
          .tiff({ compression: "jpeg", quality: 90 })
          .toBuffer(),
        "tiles.tif": await photo()
          .tiff({
            compression: "jpeg",
            quality: 90,
            tile: true,
            tileWidth: 64,
            tileHeight: 64,
          })
          .toBuffer(),
        "grey.tif": await photo()
          .greyscale()
          .tiff({ compression: "jpeg", quality: 90 })
          .toBuffer(),
        "says-ycc.tif": wrapped(6),
        "says-rgb.tif": wrapped(2),
      },
      3, // JPEG decoders round differently.
    );
    // Colour stored at half size is repeated here and blended by libtiff.
    await matchesLibtiff(
      page,
      {
        "subsampled.tif": await photo()
          .tiff({ compression: "jpeg", quality: 70 })
          .toBuffer(),
      },
      8,
    );
  });

  test("CMYK comes out as plain arithmetic, and the page says so", async ({
    page,
  }) => {
    const inks = [
      [0, 0, 0, 0],
      [255, 0, 0, 0],
      [0, 255, 255, 0],
      [0, 0, 0, 255],
      [0, 0, 0, 128],
    ];
    await openTool(page, "/tiff-to-png/");
    const out = await convert(page, {
      "ink.tif": one({
        width: 5,
        height: 1,
        samples: 4,
        photometric: 5,
        value: (x, _y, s) => inks[x][s],
      }),
    });
    const { data } = await pixels(out.get("ink.png")!);
    const seen = [0, 1, 2, 3, 4].map((i) => [
      ...data.subarray(i * 4, i * 4 + 3),
    ]);
    expect(seen).toEqual([
      [255, 255, 255],
      [0, 255, 255],
      [255, 0, 0],
      [0, 0, 0],
      [127, 127, 127],
    ]);
    await expect(el(page, "notes")).toContainText("small shifts in colour");
  });
});

test.describe("faxes", () => {
  test("every fax encoding, saved at one bit a pixel", async ({ page }) => {
    const files: Files = {};
    for (const [name, f] of Object.entries(FAXES))
      files[`${name}.tif`] = f.tiff;
    const ink = Buffer.from(
      Array.from({ length: 240 * 64 }, (_, i) =>
        faxInk(i % 240, Math.floor(i / 240)) ? 0 : 255,
      ),
    );
    const g4 = sharp(ink, { raw: { width: 240, height: 64, channels: 1 } });
    files["g4.tif"] = await g4
      .toColourspace("b-w")
      .tiff({ compression: "ccittfax4", bitdepth: 1 })
      .toBuffer();

    await openTool(page, "/tiff-to-png/");
    const out = await convert(page, files);
    for (const name of Object.keys(files)) {
      const png = out.get(name.replace(".tif", ".png"))!;
      expect(png[24], `${name} bit depth`).toBe(1);
      const { data, info } = await pixels(png);
      let wrong = 0;
      for (let i = 0; i < info.width * info.height; i++) {
        const black = faxInk(i % info.width, Math.floor(i / info.width));
        if (data[i * 4] !== (black ? 0 : 255)) wrong++;
      }
      expect(wrong, name).toBe(0);
    }
  });

  test("the JPG page suggests PNG for black and white, and only then", async ({
    page,
  }) => {
    await openTool(page, "/tiff-to-jpg/");
    await convert(page, { "fax.tif": FAXES["g3-1d"].tiff });
    await expect(
      el(page, "notes").getByRole("link", { name: "TIFF to PNG" }),
    ).toHaveAttribute("href", "/tiff-to-png/");
    await openTool(page, "/tiff-to-jpg/");
    await convert(page, { "colour.tif": one() });
    await expect(el(page, "notes")).toBeHidden();
  });

  test("a squashed fax gets its proper height, a fine one is left alone", async ({
    page,
  }) => {
    const fax = (x: number, y: number) =>
      buildTiff({
        pages: [
          pageSpec({
            width: 204,
            height: 98,
            bits: 1,
            samples: 1,
            photometric: 0,
            value: faxInk,
            tags: tag.dpi(x, y),
          }),
        ],
      });
    await openTool(page, "/tiff-to-png/");
    const out = await convert(page, {
      "standard.tif": fax(204, 98),
      "fine.tif": fax(204, 196),
      "superfine.tif": fax(204, 391),
      "nonsense.tif": fax(300, 1),
    });
    const size = async (name: string) => {
      const m = await sharp(out.get(name)!).metadata();
      return [m.width, m.height, m.density];
    };
    expect(await size("standard.png")).toEqual([204, 204, 204]);
    expect(await size("fine.png")).toEqual([204, 98, 204]);
    expect(await size("superfine.png")).toEqual([391, 98, 391]);
    expect((await size("nonsense.png")).slice(0, 2)).toEqual([204, 98]);
    // These say white is zero, so a 1 has to come out black.
    const fine = await pixels(out.get("fine.png")!);
    for (let i = 0; i < 204 * 98; i++)
      expect(fine.data[i * 4]).toBe(
        faxInk(i % 204, Math.floor(i / 204)) ? 0 : 255,
      );
    // Rows are repeated, never blended.
    const { data } = await pixels(out.get("standard.png")!);
    const row = (y: number) => data.subarray(y * 816, (y + 1) * 816);
    const src = (await pixels(out.get("fine.png")!)).data;
    for (let y = 0; y < 204; y++) {
      const from = Math.floor(((y + 0.5) * 98) / 204);
      expect(row(y).equals(src.subarray(from * 816, (from + 1) * 816))).toBe(
        true,
      );
    }
    await expect(el(page, "notes")).toContainText("weren't square");
  });

  test("one bad line is filled in and mentioned, many are refused", async ({
    page,
  }) => {
    const { tiff } = FAXES["g3-1d"];
    const hurt = (every: number) => {
      const b = Buffer.from(tiff);
      for (let i = 60; i < 900; i += every) b[i] ^= 0x5a;
      return b;
    };
    await openTool(page, "/tiff-to-png/");
    await convert(page, { "line.tif": hurt(2000) });
    await expect(el(page, "notes")).toContainText("damaged rows");
    await openTool(page, "/tiff-to-png/");
    await choose(page, { "bad.tif": hurt(20) });
    await el(page, "convert-btn").click();
    await expect(el(page, "err-list")).toContainText("rows can't be read");
  });
});

test.describe("pages", () => {
  const flat = (v: number, over: Partial<PageSpec> = {}) =>
    pageSpec({ samples: 1, photometric: 1, value: () => v, ...over });

  test("every page is saved, thumbnails and masks are not", async ({
    page,
  }) => {
    const tiff = buildTiff({
      pages: [
        flat(10, { tags: [tag.subfile(2)] }),
        flat(99, { width: 20, height: 14, tags: [tag.subfile(1)] }),
        flat(20, { tags: [tag.subfile(2)] }),
        // Small, but not marked as a copy of anything: a real page.
        flat(30, { width: 20, height: 14 }),
        flat(1, { bits: 1, photometric: 4, tags: [tag.subfile(4)] }),
      ],
    });
    await openTool(page, "/tiff-to-jpg/");
    await choose(page, { "scan.tiff": tiff });
    await expect(el(page, "files")).toContainText("3 pages");
    await expect(el(page, "summary")).toContainText(
      "each saved as its own JPG",
    );
    await el(page, "convert-btn").click();
    await expect(el(page, "done-title")).toHaveText("3 JPGs ready");
    await expect(el(page, "notes")).toContainText("scan.tiff has 3 pages");
    const out = await save(page);
    expect([...out.keys()]).toEqual([
      "scan-page-01.jpg",
      "scan-page-02.jpg",
      "scan-page-03.jpg",
    ]);
    const shades = [];
    for (const jpg of out.values()) shades.push((await pixels(jpg)).data[0]);
    expect(shades).toEqual([10, 20, 30]);
  });

  test("a page wrongly marked as a thumbnail is not lost", async ({ page }) => {
    await openTool(page, "/tiff-to-png/");
    const out = await convert(page, {
      "only.tif": buildTiff({ pages: [flat(7, { tags: [tag.subfile(1)] })] }),
      "bigger.tif": buildTiff({
        pages: [
          flat(8, { width: 20, height: 14 }),
          flat(9, { tags: [tag.subfile(1)] }),
        ],
      }),
      "nested.tif": buildTiff({
        pages: [flat(5, { width: 9, height: 6, tags: [tag.subfile(1)] })],
        nested: [flat(6)],
      }),
    });
    expect([...out.keys()].sort()).toEqual([
      "bigger-page-01.png",
      "bigger-page-02.png",
      "nested.png",
      "only.png",
    ]);
    const nested = await pixels(out.get("nested.png")!);
    expect([nested.info.width, nested.data[0]]).toEqual([W, 6]);
  });

  test("libvips pyramids give one picture", async ({ page }) => {
    const tiff = await sharp({
      create: { width: 600, height: 400, channels: 3, background: "#269" },
    })
      .tiff({ pyramid: true, tile: true, compression: "lzw" })
      .toBuffer();
    expect((await sharp(tiff).metadata()).pages).toBeGreaterThan(1);
    await openTool(page, "/tiff-to-png/");
    const out = await convert(page, { "deep.tif": tiff });
    expect([...out.keys()]).toEqual(["deep.png"]);
    expect((await pixels(out.get("deep.png")!)).info.width).toBe(600);
  });

  test("a page list that breaks off is reported", async ({ page }) => {
    await openTool(page, "/tiff-to-png/");
    const out = await convert(page, {
      "cut.tif": buildTiff({ pages: [flat(1), flat(2)], dangling: true }),
    });
    expect(out.size).toBe(2);
    await expect(el(page, "notes")).toContainText("there may have been more");
  });

  test("so is a file cut off before its next-page pointer", async ({
    page,
  }) => {
    const whole = buildTiff({ pages: [flat(1)] });
    const at = whole.readUInt32LE(4);
    const end = at + 2 + whole.readUInt16LE(at) * 12;
    // Move the page description to the very end, without its pointer.
    const cut = Buffer.concat([whole, whole.subarray(at, end)]);
    cut.writeUInt32LE(whole.length, 4);
    await openTool(page, "/tiff-to-png/");
    expect((await convert(page, { "cut.tif": cut })).size).toBe(1);
    await expect(el(page, "notes")).toContainText("there may have been more");
  });

  test("one unreadable page doesn't take the others with it", async ({
    page,
  }) => {
    await openTool(page, "/tiff-to-png/");
    const out = await convert(page, {
      "mixed.tif": buildTiff({
        pages: [flat(1), flat(2, { tags: [[259, SHORT, [34712]]] }), flat(3)],
      }),
    });
    expect([...out.keys()]).toEqual(["mixed-page-01.png", "mixed-page-03.png"]);
    await expect(el(page, "done-title")).toHaveText("2 PNGs ready, 1 problem");
    await expect(el(page, "notes")).toContainText(
      "mixed.tif, page 2 was not converted. This TIFF uses JPEG 2000",
    );
  });
});

test.describe("what goes into the output", () => {
  test("JPG: quality, background, resolution", async ({ page }) => {
    const tiff = one({
      samples: 4,
      value: (x, y, s) => (s === 3 ? (x < 45 ? 0 : 255) : texture(x, y, s)),
      tags: [tag.extra(2), ...tag.dpi(300, 300)],
    });
    const at = async (quality: string) => {
      await openTool(page, "/tiff-to-jpg/");
      await choose(page, { "a.tif": tiff });
      await expect(el(page, "quality-value")).toHaveText("92%");
      await el(page, "quality").fill(quality);
      await el(page, "background").fill("#ff0000");
      await el(page, "convert-btn").click();
      await expect(el(page, "done-title")).toHaveText("1 JPG ready");
      return (await save(page)).get("a.jpg")!;
    };
    const [low, high] = [await at("40"), await at("100")];
    expect(high.length).toBeGreaterThan(low.length * 1.5);
    const meta = await sharp(high).metadata();
    expect([meta.format, meta.density]).toEqual(["jpeg", 300]);
    const { data } = await pixels(high);
    const [r, g, b] = data.subarray((30 * W + 10) * 4);
    expect(r).toBeGreaterThan(245);
    expect(Math.max(g, b)).toBeLessThan(10);
  });

  test("the colour profile stays, camera and location details don't", async ({
    page,
  }) => {
    const text = (t: string) => Array.from(Buffer.from(t + "\0"));
    const { icc } = await sharp(
      await plain().withIccProfile("p3").png().toBuffer(),
    ).metadata();
    const tiff = one({
      value: () => 120,
      tags: [
        [271, 2, text("Latchcam")],
        [315, 2, text("Someone Private")],
        [700, 1, text("<exif:GPSLatitude>51,30.1N</exif:GPSLatitude>")],
        [34675, 7, [...icc!]],
      ],
    });
    expect(tiff.includes("GPSLatitude")).toBe(true);

    for (const format of ["jpg", "png"]) {
      await openTool(page, `/tiff-to-${format}/`);
      const out = (await convert(page, { "p.tif": tiff })).get(`p.${format}`)!;
      const meta = await sharp(out).metadata();
      expect(meta.icc?.equals(icc!)).toBe(true);
      expect(out.includes("Latchcam")).toBe(false);
      expect(out.includes("Someone Private")).toBe(false);
      expect(out.includes("GPS")).toBe(false);
      expect(meta.xmp).toBeUndefined();
      expect(await worst(out, tiff)).toBeLessThanOrEqual(3);
    }
  });

  test("a 35 megapixel scan converts without freezing the page", async ({
    page,
  }) => {
    const text = `<svg xmlns="http://www.w3.org/2000/svg" width="4960" height="7016"><rect width="100%" height="100%" fill="#fff"/><g font-size="120" font-family="serif">${Array.from({ length: 40 }, (_, i) => `<text x="300" y="${400 + i * 160}">Line ${i} of a page scanned at 600 dots an inch</text>`).join("")}</g></svg>`;
    const tiff = await sharp(Buffer.from(text), { limitInputPixels: false })
      .flatten()
      .toColourspace("b-w")
      .greyscale()
      .tiff({
        compression: "ccittfax4",
        bitdepth: 1,
        xres: 600 / 25.4,
        yres: 600 / 25.4,
      })
      .toBuffer();
    for (const format of ["png", "jpg"]) {
      await openTool(page, `/tiff-to-${format}/`);
      await page.evaluate(() => {
        const t = window as unknown as { gap: number };
        t.gap = 0;
        let last = performance.now();
        setInterval(() => {
          t.gap = Math.max(t.gap, performance.now() - last);
          last = performance.now();
        }, 10);
      });
      const out = (await convert(page, { "a4.tif": tiff })).get(
        `a4.${format}`,
      )!;
      expect(
        await page.evaluate(() => (window as unknown as { gap: number }).gap),
      ).toBeLessThan(1000);
      expect(await worst(out, tiff)).toBeLessThanOrEqual(
        format === "png" ? 0 : 120,
      );
      const { data } = await pixels(out);
      const mean = data.reduce((n, v) => n + v, 0) / data.length;
      expect(mean).toBeGreaterThan(200);
      expect(mean).toBeLessThan(254);
    }
  });
});

test.describe("refusals", () => {
  test("says what is wrong, for each kind of file it can't read", async ({
    page,
  }) => {
    const lzw = await plain().tiff({ compression: "lzw" }).toBuffer();
    const signed = (n: number): PageSpec["tags"] => [[339, SHORT, [n]]];
    const grey = { samples: 1, photometric: 1 };
    const cases: [string, Buffer, string][] = [
      ["big", await plain().tiff({ bigtiff: true }).toBuffer(), "BigTIFF"],
      ["png", await plain().png().toBuffer(), "really a PNG"],
      ["jpeg", await plain().jpeg().toBuffer(), "really a JPG (JPEG)"],
      ["pdf", Buffer.from("%PDF-1.7\n1 0 obj"), "really a PDF"],
      [
        "page",
        Buffer.from("<!DOCTYPE html><html>"),
        "download probably failed",
      ],
      ["junk", Buffer.from("nothing to see here"), "contents don't match"],
      ["empty", Buffer.alloc(0), "file is empty"],
      ["cut", lzw.subarray(0, 600), "Part of the file is missing"],
      ["raw", one({ ...grey, photometric: 32803 }), "camera raw"],
      [
        "float",
        one({ ...grey, bits: 32, value: (x) => x / 90, tags: signed(3) }),
        "floating point",
      ],
      ["signed", one({ ...grey, bits: 16, tags: signed(2) }), "signed numbers"],
      ["lab", one({ photometric: 8 }), "Lab colour"],
      [
        "webp",
        await plain().tiff({ compression: "webp" }).toBuffer(),
        "WebP compression",
      ],
      ["oldjpeg", one({ tags: [[259, SHORT, [6]]] }), "old form of JPEG"],
      [
        "12bit",
        one({ ...grey, bits: 12, strips: [Buffer.alloc(9000)] }),
        "12 bits",
      ],
      [
        "short",
        one({
          compression: 8,
          strips: [Buffer.from("789c030000000001", "hex")],
        }),
        "stops too early",
      ],
      [
        "huge",
        one({ width: 20000, height: 20000, strips: [Buffer.alloc(9)] }),
        "400 megapixels",
      ],
    ];
    for (const [name, tiff, message] of cases) {
      await openTool(page, "/tiff-to-jpg/");
      await choose(page, { [`${name}.tif`]: tiff });
      const list = el(page, "err-list");
      // Some are caught on opening, the rest once the pixels are read.
      await expect(async () => {
        const go = el(page, "convert-btn");
        if (await go.isVisible())
          await go.click({ timeout: 500 }).catch(() => {});
        await expect(list, name).toContainText(message, { timeout: 1000 });
      }).toPass();
      await expect(list).toContainText(`${name}.tif`);
    }
  });

  test("points a renamed file to the right tool", async ({ page }) => {
    await openTool(page, "/tiff-to-jpg/");
    await choose(page, { "logo.tif": await plain().png().toBuffer() });
    await expect(el(page, "err-list")).toContainText(
      "ending of its name to .png",
    );
    await expect(el(page, "err-list").getByRole("link")).toHaveAttribute(
      "href",
      "/png-to-jpg/",
    );
    await el(page, "retry-btn").click();
    await expect(el(page, "browse-btn")).toBeFocused();
  });

  test("a bad file in a batch is reported beside the good ones", async ({
    page,
  }) => {
    await openTool(page, "/tiff-to-png/");
    await choose(page, {
      "good.tif": one(),
      "fake.tif": await plain().png().toBuffer(),
      "notes.txt": Buffer.from("hello"),
    });
    await expect(el(page, "files")).toContainText("really a PNG");
    await el(page, "convert-btn").click();
    await expect(el(page, "done-title")).toHaveText("1 PNG ready, 1 problem");
    expect([...(await save(page)).keys()]).toEqual(["good.png"]);
  });
});

test.describe("the widget", () => {
  test("nothing heavy loads until a file is chosen, and nothing leaves", async ({
    page,
    baseURL,
  }) => {
    const seen: string[] = [];
    page.on("request", (r) => seen.push(r.url()));
    const origins = watchOrigins(page, baseURL!);
    await openTool(page, "/tiff-to-jpg/");
    await page.waitForLoadState("networkidle");
    expect(seen.filter((u) => /worker|utif|jszip/i.test(u))).toEqual([]);
    await convert(page, { "a.tif": one(), "b.tif": FAXES["g3-1d"].tiff });
    expect(seen.some((u) => /tiff\.worker/.test(u))).toBe(true);
    origins.assertNoneOffOrigin();
  });

  test("limits, clashing names and removing a file", async ({
    page,
  }, testInfo) => {
    await openTool(page, "/tiff-to-png/");
    const many: Files = {};
    for (let i = 0; i < 12; i++) many[`f${i}.tif`] = one();
    await choose(page, many);
    await expect(el(page, "left-out")).toContainText("f11.tif was left out");
    await expect(el(page, "files").locator(".filerow")).toHaveCount(10);
    for (let i = 0; i < 10; i++)
      await page.getByRole("button", { name: `Remove f${i}.tif` }).click();
    await expect(el(page, "dropzone")).toBeVisible();

    const out = await convert(page, { "x.tif": one(), "x.tiff": one() });
    expect([...out.keys()]).toEqual(["x.png", "x (2).png"]);

    await el(page, "again-btn").click();
    const big = testInfo.outputPath("big.tif");
    writeFileSync(big, Buffer.alloc(50 * 1024 * 1024 + 1));
    await el(page, "file-input").setInputFiles(big);
    await expect(el(page, "err-list")).toContainText("the limit is 50 MB");
  });

  test("cancel stops the work, and the next file still converts", async ({
    page,
  }) => {
    const noise = await sharp({
      create: {
        width: 4000,
        height: 3000,
        channels: 3,
        background: "#888",
        noise: { type: "gaussian", mean: 128, sigma: 40 },
      },
    })
      .tiff({ compression: "lzw" })
      .toBuffer();
    await openTool(page, "/tiff-to-png/");
    await choose(page, { "slow.tif": noise });
    await expect(el(page, "files")).toContainText("1 page");
    await el(page, "convert-btn").click();
    await el(page, "cancel-btn").click();
    await expect(el(page, "dropzone")).toBeVisible();
    const out = await convert(page, { "next.tif": one() });
    expect([...out.keys()]).toEqual(["next.png"]);
    await expect(el(page, "results").locator(".filerow")).toHaveCount(1);
  });

  test("works from the keyboard", async ({ page, browserName }) => {
    await openTool(page, "/tiff-to-jpg/");
    await el(page, "browse-btn").focus();
    const chooser = page.waitForEvent("filechooser");
    await page.keyboard.press("Enter");
    await (
      await chooser
    ).setFiles({ name: "k.tif", mimeType: "image/tiff", buffer: one() });
    await expect(el(page, "files")).toContainText("1 page");
    if (browserName === "chromium") {
      // Safari only tabs to buttons if a system setting says so.
      await page.keyboard.press("Tab");
      await expect(
        page.getByRole("button", { name: "Remove k.tif" }),
      ).toBeFocused();
    }
    await el(page, "convert-btn").focus();
    await page.keyboard.press("Enter");
    await expect(el(page, "done-title")).toBeFocused();
  });
});
