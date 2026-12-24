// /cr2-to-jpg/, checked on the files it saves. The JPG inside a RAW file has to
// come out with the same pixels, and with a header that says what the bare one
// didn't: which way up, which colours, and when.

import { expect, test, type Page } from "@playwright/test";
import JSZip from "jszip";
import sharp from "sharp";
import { DATE, FILLER, makeCr2, makeCr3, PRIVATE, type RawSpec } from "./canon-raw-fixtures";
import { downloadBytes, dropSized, openTool, watchOrigins } from "./helpers";

const PATH = "/cr2-to-jpg/";
const W = 640;
const H = 416;

/** A picture with a different colour in each corner, so a wrong turn shows. */
const picture = async (width = W, height = H) => {
  const px = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const at = (y * width + x) * 3;
      const left = x < width / 2;
      const top = y < height / 2;
      px.set(top ? (left ? [220, 40, 40] : [40, 200, 40]) : left ? [40, 60, 220] : [230, 220, 60], at);
    }
  return sharp(px, { raw: { width, height, channels: 3 } })
    .jpeg({ quality: 80 })
    .toBuffer();
};
const spec = async (over: Partial<RawSpec> = {}): Promise<RawSpec> => ({
  jpeg: await picture(),
  thumb: await picture(160, 104),
  full: [W, H],
  ...over,
});

const el = (page: Page, name: string) =>
  page.locator('[data-el="widget"]').locator(`[data-el="${name}"]`);

const choose = (page: Page, files: Record<string, Buffer>) =>
  el(page, "file-input").setInputFiles(
    Object.entries(files).map(([name, buffer]) => ({ name, mimeType: "", buffer })),
  );

async function save(page: Page): Promise<{ name: string; bytes: Buffer }> {
  const waiting = page.waitForEvent("download");
  await el(page, "download-btn").click();
  const d = await waiting;
  return { name: d.suggestedFilename(), bytes: Buffer.from(await downloadBytes(d)) };
}

async function convert(page: Page, files: Record<string, Buffer>) {
  await choose(page, files);
  await el(page, "convert-btn").click();
  await expect(el(page, "done-title")).toBeVisible();
  return save(page);
}

/** Decoded without turning and without converting colours. */
const pixels = async (jpeg: Buffer) => {
  let at = 2;
  while (jpeg[at + 1] === 0xe1 || jpeg[at + 1] === 0xe2) at += 2 + jpeg.readUInt16BE(at + 2);
  return sharp(Buffer.concat([jpeg.subarray(0, 2), jpeg.subarray(at)])).raw().toBuffer();
};

for (const [ext, make] of [["CR2", makeCr2], ["CR3", makeCr3]] as const) {
  test(`${ext}: the stored picture comes out unchanged, with its date and settings`, async ({ page, baseURL }) => {
    const origins = watchOrigins(page, baseURL!);
    await openTool(page, PATH);
    const s = await spec();
    const { name, bytes } = await convert(page, { [`IMG_0001.${ext}`]: make(s) });
    expect(name).toBe("IMG_0001.jpg");
    expect((await pixels(bytes)).equals(await pixels(s.jpeg))).toBe(true);
    const meta = await sharp(bytes).metadata();
    expect([meta.width, meta.height, meta.orientation, meta.icc]).toEqual([W, H, 1, undefined]);
    const exif = meta.exif!.toString("latin1");
    for (const kept of [DATE, "Canon EOS Test", "EF50mm f/1.8 STM"]) expect(exif).toContain(kept);
    for (const gone of PRIVATE) expect(bytes.toString("latin1")).not.toContain(gone);
    // GPS would be a directory of its own, pointed to by this tag.
    expect(meta.exif!.includes(Buffer.from([0x25, 0x88]))).toBe(false);
    origins.assertNoneOffOrigin();
  });

  test(`${ext}: a portrait photo is the right way up`, async ({ page }) => {
    await openTool(page, PATH);
    await choose(page, { [`a.${ext}`]: make(await spec({ orientation: 8 })) });
    await expect(el(page, "files")).toContainText(`${H} × ${W}`);
    await el(page, "convert-btn").click();
    await expect(el(page, "results")).toContainText(`${H} × ${W}`);
    const { bytes } = await save(page);
    // What a browser shows: turned a quarter anticlockwise, so the corner that
    // was top right is now top left.
    const corner = await page.evaluate(async (b64) => {
      const img = new Image();
      img.src = `data:image/jpeg;base64,${b64}`;
      await img.decode();
      const c = document.createElement("canvas");
      c.width = img.naturalWidth;
      c.height = img.naturalHeight;
      const ctx = c.getContext("2d")!;
      ctx.drawImage(img, 0, 0);
      return { w: c.width, h: c.height, px: Array.from(ctx.getImageData(20, 20, 1, 1).data) };
    }, bytes.toString("base64"));
    expect([corner.w, corner.h]).toEqual([H, W]);
    expect(corner.px[1]).toBeGreaterThan(150);
    expect(corner.px[0]).toBeLessThan(90);
  });

  test(`${ext}: an Adobe RGB photo gets a colour profile that works`, async ({ page }) => {
    await openTool(page, PATH);
    const s = await spec({ colorSpace: 0xffff });
    const { bytes } = await convert(page, { [`_MG_0001.${ext}`]: make(s) });
    await expect(el(page, "notes")).toContainText("Adobe RGB");
    expect((await pixels(bytes)).equals(await pixels(s.jpeg))).toBe(true);
    expect((await sharp(bytes).metadata()).icc!.toString("latin1")).toContain("Compatible with Adobe RGB (1998)");
    // Read through the profile, the green comes out stronger than its bare numbers.
    const at = (await sharp(bytes).toColourspace("srgb").raw().toBuffer()).subarray((20 * W + W - 20) * 3);
    const bare = (await pixels(bytes)).subarray((20 * W + W - 20) * 3);
    expect(at[0]).toBeLessThan(bare[0]);
  });

  test(`${ext}: a small stored JPG is pointed out before converting`, async ({ page }) => {
    await openTool(page, PATH);
    await choose(page, { [`old.${ext}`]: make(await spec({ full: [3456, 2304] })) });
    await expect(el(page, "files")).toContainText(`only a small JPG inside, ${W} × ${H}`);
    await el(page, "convert-btn").click();
    await expect(el(page, "notes")).toContainText("The full photo is 3456 × 2304");
  });
}

test("a batch comes in one ZIP, with every name kept apart and dated", async ({ page }) => {
  await openTool(page, PATH);
  const s = await spec();
  const { name, bytes } = await convert(page, {
    "IMG_1.CR2": makeCr2(s),
    "img_1.cr3": makeCr3(s),
    "IMG_2.CR3": makeCr3(s),
    "broken.CR2": Buffer.from("not a photo at all, just text"),
  });
  expect(name).toBe("cr2-to-jpg.zip");
  await expect(el(page, "done-title")).toHaveText("3 JPGs ready, 1 problem");
  await expect(el(page, "notes")).toContainText("broken.CR2 was not converted");
  const zip = await JSZip.loadAsync(bytes, { checkCRC32: true });
  expect(Object.keys(zip.files)).toEqual(["IMG_1.jpg", "img_1 (2).jpg", "IMG_2.jpg"]);
  expect(zip.files["IMG_1.jpg"].date.toISOString()).toBe("2024-03-09T16:45:20.000Z");
  for (const f of Object.values(zip.files))
    expect((await pixels(await f.async("nodebuffer"))).equals(await pixels(s.jpeg))).toBe(true);

  await el(page, "again-btn").click();
  await expect(el(page, "browse-btn")).toBeFocused();
});

test("a CR3 falls back to its preview, and says so when it has no JPG", async ({ page }) => {
  await openTool(page, PATH);
  const preview = await picture(324, 216);
  const { bytes } = await convert(page, {
    "a.CR3": makeCr3(await spec({ noJpeg: true, preview, full: [6000, 4000] })),
  });
  expect((await pixels(bytes)).equals(await pixels(preview))).toBe(true);
  await expect(el(page, "notes")).toContainText("only stored a small JPG");

  await el(page, "again-btn").click();
  await choose(page, { "hdr.CR3": makeCr3(await spec({ noJpeg: true })) });
  await expect(el(page, "err-list")).toContainText("HDR PQ");
});

test("a RAW burst says that only its first shot was saved", async ({ page }) => {
  await openTool(page, PATH);
  await convert(page, { "CSI_0001.CR3": makeCr3(await spec({ shots: 3 })) });
  await expect(el(page, "notes")).toContainText("Only the first shot was saved");
});

test("files it can't convert get a plain reason", async ({ page }) => {
  await openTool(page, PATH);
  const cr2 = makeCr2(await spec());
  const cr3 = makeCr3(await spec());
  const crw = Buffer.concat([Buffer.from("49491a000000", "hex"), Buffer.from("HEAPCCDR"), Buffer.alloc(400)]);
  for (const [name, bytes, why] of [
    ["empty.CR2", Buffer.alloc(0), "It is empty"],
    ["cut.CR2", cr2.subarray(0, cr2.length - FILLER.length - 500), "Part of the file is missing"],
    ["cut.CR3", cr3.subarray(0, cr3.length - FILLER.length - 500), "Part of the file is missing"],
    ["renamed.CR2", await picture(), "already a JPG"],
    ["old.CR2", crw, "It is a CRW"],
    ["photo.nef", cr2, "only takes Canon"],
  ] as const) {
    await choose(page, { [name]: bytes });
    await expect(el(page, "err-list"), name).toContainText(why);
    await el(page, "retry-btn").click();
  }
});

test("other files dropped with the photos are left out, and nothing loads early", async ({ page }) => {
  const seen: string[] = [];
  page.on("request", (r) => seen.push(r.url()));
  await openTool(page, PATH);
  await page.waitForLoadState("networkidle");
  expect(seen.filter((u) => /canonRaw\.|zipWriter/.test(u))).toEqual([]);
  const s = await spec();
  const others = Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`IMG_${i}.JPG`, Buffer.from("x")]));
  await choose(page, { ...others, "a.CR2": makeCr2(s), "b.CR2": makeCr2(s) });
  await expect(el(page, "left-out")).toContainText("IMG_0.JPG was left out");
  await expect(el(page, "left-out")).toContainText("2 more files were left out");
  await el(page, "files").getByRole("button", { name: "Remove a.CR2" }).click();
  await expect(el(page, "convert-label")).toHaveText("Convert to JPG");
  await el(page, "convert-btn").click();
  expect((await save(page)).name).toBe("b.jpg");
});

test("the size limit shown is the one that's kept to", async ({ page }) => {
  await openTool(page, PATH);
  await expect(page.locator(".dz-hint")).toHaveText("Accepts .cr2 and .cr3 · up to 200 photos, 200 MB each");
  const limit = 200 * 1024 * 1024;
  await dropSized(page, { name: "big.cr2", size: limit + 1 });
  await expect(el(page, "err-code")).toHaveText("FILE_TOO_LARGE");
  await expect(el(page, "err-list")).toContainText("the limit is 200 MB");
  await el(page, "retry-btn").click();
  // Exactly the limit gets as far as being read. There's no photo in it.
  await dropSized(page, { name: "big.cr2", size: limit, head: "no photo" });
  await expect(el(page, "err-code")).toHaveText(/./);
  await expect(el(page, "err-code")).not.toHaveText("FILE_TOO_LARGE");
});
