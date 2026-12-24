// The GIF compressor: the engine on its own (every test decodes the output and
// compares it with the source, frame by frame and moment by moment), then the
// page around it.

import { expect, test, type Page } from "@playwright/test";
import { buildGif, photoGif, RGBW, threeColourGif, type FrameSpec } from "./gif-fixtures";
import { downloadBytes, openTool, watchOrigins } from "./helpers";
import { composeFrames, durationMs, parseGif, playbackMs } from "../src/lib/gif";
import { compressGif, type CompressOptions } from "../src/lib/gifCompress";

const LOSSLESS: CompressOptions = { strength: 0, colours: 256, skip: 0 };
const BALANCED: CompressOptions = { strength: 35, colours: 256, skip: 0 };
const STRONG: CompressOptions = { strength: 60, colours: 128, skip: 0 };

/** Every picture in a GIF with the moment it appears, repeats joined up. */
function timeline(bytes: Uint8Array) {
  const gif = parseGif(bytes);
  const shots: { at: number; rgba: Uint8ClampedArray }[] = [];
  let at = 0;
  for (const f of composeFrames(bytes, gif)) {
    shots.push({ at, rgba: f.rgba.slice() });
    at += f.ms;
  }
  return { gif, shots, length: at };
}

/** Compare what is on screen at every moment something changes in either. */
function compare(a: Uint8Array, b: Uint8Array) {
  const x = timeline(a);
  const y = timeline(b);
  const pick = (t: typeof x, at: number) => t.shots.findLast((s) => s.at <= at)!.rgba;
  let worst = 0;
  let sum = 0;
  let n = 0;
  let alpha = 0;
  for (const at of new Set([...x.shots, ...y.shots].map((s) => s.at))) {
    const p = pick(x, at);
    const q = pick(y, at);
    for (let i = 0; i < p.length; i += 4) {
      if (p[i + 3] !== q[i + 3]) alpha++;
      if (!p[i + 3] || !q[i + 3]) continue;
      for (let c = 0; c < 3; c++) {
        const d = Math.abs(p[i + c] - q[i + c]);
        worst = Math.max(worst, d);
        sum += d;
        n++;
      }
    }
  }
  return { worst, mean: n ? sum / n : 0, alpha, sameLength: x.length === y.length };
}

/** A square moving over a clear background, wiped between frames. */
function sticker(frames = 8, disposal = 2): Buffer {
  const specs: FrameSpec[] = [];
  for (let f = 0; f < frames; f++) {
    const pixels = new Uint8Array(40 * 30).fill(3);
    for (let y = 8; y < 20; y++)
      for (let x = 2 + f * 3; x < 14 + f * 3; x++) pixels[y * 40 + x] = (x + y) % 5 === 0 ? 1 : 0;
    specs.push({ width: 40, height: 30, pixels, transparent: 3, disposal, delay: 7 });
  }
  return buildGif({ width: 40, height: 30, palette: RGBW, loop: 0, frames: specs });
}

test.describe("engine", () => {
  test.beforeEach(({ browserName }) => {
    test.skip(browserName !== "chromium", "runs in Node, once is enough");
  });

  test("lossless output is the same picture at every moment", async () => {
    // photoGif has a 256-colour table per frame and patches with transparency:
    // far more than 256 colours in all, so this is not the easy case.
    const src = await photoGif(8);
    const out = compressGif(src, LOSSLESS);
    expect(out.exact).toBe(true);
    expect(compare(src, out.bytes)).toEqual({ worst: 0, mean: 0, alpha: 0, sameLength: true });
  });

  test("a frame that uses all 256 colours survives lossless", () => {
    const palette = Array.from({ length: 256 }, (_, i) => [i, 255 - i, (i * 7) & 255]);
    const all = Uint8Array.from({ length: 1024 }, (_, i) => i & 255);
    const frames = [
      { width: 32, height: 32, pixels: all, palette },
      { width: 32, height: 32, pixels: all.map((v) => v ^ 255), palette },
      // Different colours, so that no table can be shared.
      { width: 32, height: 32, pixels: all, palette: palette.map(([r, g, b]) => [b, r, g]) },
    ];
    const src = buildGif({ width: 32, height: 32, palette: RGBW, loop: 0, frames });
    const out = compressGif(src, LOSSLESS);
    expect(out.exact).toBe(true);
    expect(compare(src, out.bytes)).toMatchObject({ worst: 0, alpha: 0 });
  });

  test("each strength saves more, within a known error", async () => {
    const src = await photoGif(10, 240, 180);
    const light = compressGif(src, { ...BALANCED, strength: 20 });
    const balanced = compressGif(src, BALANCED);
    const strong = compressGif(src, STRONG);
    expect(light.bytes.length).toBeLessThan(src.length * 0.9);
    expect(balanced.bytes.length).toBeLessThan(light.bytes.length * 0.85);
    expect(strong.bytes.length).toBeLessThan(balanced.bytes.length * 0.85);
    // The tolerance is set against the source, so this holds in the last frame as
    // much as the first. Red counts least, hence the room above 0.48 per step.
    expect(compare(src, light.bytes).worst).toBeLessThan(35);
    expect(compare(src, balanced.bytes).worst).toBeLessThan(45);
    expect(compare(src, strong.bytes).worst).toBeLessThan(70);
    expect(compare(src, balanced.bytes).mean).toBeLessThan(8);
    expect(balanced.exact).toBe(false);
  });

  test("plain areas keep their exact colour and still areas don't flicker", () => {
    // Pale panels a few steps apart, the first thing a sloppy matcher blends.
    const palette = [[255, 255, 255], [248, 249, 251], [236, 239, 243], [30, 30, 30]];
    const base = Uint8Array.from({ length: 200 * 100 }, (_, i) => {
      const x = i % 200;
      const y = Math.floor(i / 200);
      if (y > 40 && y < 50 && x > 60 && x < 160 && (x * y) % 7 < 3) return 3;
      return x < 40 ? 1 : x < 60 ? 2 : 0;
    });
    const frames = Array.from({ length: 6 }, (_, f) => {
      const pixels = base.slice();
      for (let y = 60; y < 70; y++) for (let x = 0; x < 10; x++) pixels[y * 200 + 70 + f * 12 + x] = 3;
      return { width: 200, height: 100, pixels };
    });
    const src = buildGif({ width: 200, height: 100, palette, loop: 0, frames });
    const out = timeline(compressGif(src, STRONG).bytes);
    const at = (shot: number, x: number, y: number) =>
      [...out.shots[shot].rgba.subarray((y * 200 + x) * 4, (y * 200 + x) * 4 + 3)];
    expect(at(0, 10, 10)).toEqual([248, 249, 251]);
    expect(at(0, 50, 10)).toEqual([236, 239, 243]);
    expect(at(0, 120, 10)).toEqual([255, 255, 255]);
    // Text that never moves is painted once.
    for (const shot of out.shots)
      for (let i = 40 * 200 * 4; i < 51 * 200 * 4; i++)
        if (shot.rgba[i] !== out.shots[0].rgba[i]) throw new Error("a still pixel changed");
  });

  for (const disposal of [2, 3])
    test(`transparency comes back between frames (disposal ${disposal})`, () => {
      const src = sticker(8, disposal);
      for (const options of [LOSSLESS, BALANCED, STRONG]) {
        const out = compressGif(src, options);
        expect(compare(src, out.bytes)).toMatchObject({ worst: 0, alpha: 0, sameLength: true });
        expect(out.bytes.length).toBeLessThan(src.length);
      }
    });

  test("a GIF that blinks to nothing still blinks", () => {
    const on: FrameSpec = { width: 20, height: 20, pixels: 0, transparent: 3, disposal: 2, delay: 30 };
    const off: FrameSpec = { ...on, pixels: 3, delay: 20 };
    const src = buildGif({ width: 20, height: 20, palette: RGBW, loop: 0, frames: [on, off, on, off] });
    const out = compressGif(src, BALANCED).bytes;
    expect(compare(src, out)).toMatchObject({ worst: 0, alpha: 0, sameLength: true });
  });

  test("loop count and frame times are kept", () => {
    for (const loop of [undefined, 0, 1, 7]) {
      const frames = [0, 1, 2, 7, 500].map((delay, i) => ({ width: 8, height: 8, pixels: i % 4, delay }));
      const src = buildGif({ width: 8, height: 8, palette: RGBW, loop, frames });
      const gif = parseGif(compressGif(src, BALANCED).bytes);
      expect(gif.loop).toBe(loop ?? null);
      expect(gif.frames.map((f) => f.delay)).toEqual([0, 1, 2, 7, 500]);
      expect(gif.truncated).toBe(false);
    }
  });

  test("identical frames are joined, and the time still adds up", () => {
    const frames = [0, 0, 0, 1].map((pixels, i) => ({ width: 8, height: 8, pixels, delay: [0, 5, 65530, 9][i] }));
    const src = buildGif({ width: 8, height: 8, palette: RGBW, loop: 0, frames });
    const out = parseGif(compressGif(src, LOSSLESS).bytes);
    // 10 (a stored 0 plays as 10) + 5, then a delay too long to add to it.
    expect(out.frames.map((f) => f.delay)).toEqual([15, 65530, 9]);
    expect(durationMs(out)).toBe(durationMs(parseGif(src)));
  });

  test("dropping frames keeps the length and the remaining pictures", async () => {
    // Few colours: the kept frames are exact. Photo: a patch may then need the
    // colours of two source tables, more than one can hold, so nearly exact.
    for (const [src, limit] of [[sticker(9), 0], [await photoGif(9), 16]] as const) {
      const before = timeline(src);
      for (const [skip, kept] of [[2, [0, 2, 4, 6, 8]], [3, [0, 1, 3, 4, 6, 7]]] as const) {
        const packed = compressGif(src, { ...LOSSLESS, skip });
        const out = timeline(packed.bytes);
        expect(packed.exact).toBe(false);
        expect(out.length).toBe(before.length);
        expect(out.shots.length).toBe(kept.length);
        kept.forEach((index, i) => {
          const was = before.shots[index];
          expect(out.shots[i].at).toBe(was.at);
          const worst = out.shots[i].rgba.reduce((most, v, k) => Math.max(most, Math.abs(v - was.rgba[k])), 0);
          expect(worst).toBeLessThanOrEqual(limit);
        });
      }
    }
  });

  test("scaling averages the picture and keeps its shape", () => {
    // Left half red, right half blue, with an odd size so edges don't line up.
    const pixels = Uint8Array.from({ length: 90 * 61 }, (_, i) => (i % 90 < 45 ? 0 : 2));
    const src = buildGif({ width: 90, height: 61, palette: RGBW, loop: 0, frames: [{ width: 90, height: 61, pixels }] });
    const out = compressGif(src, { ...LOSSLESS, width: 30 });
    expect([out.width, out.height]).toEqual([30, 20]);
    expect(out.exact).toBe(false);
    const { rgba } = timeline(out.bytes).shots[0];
    expect([...rgba.subarray(4 * 14, 4 * 14 + 4)]).toEqual([255, 0, 0, 255]);
    expect([...rgba.subarray(4 * 15, 4 * 15 + 4)]).toEqual([0, 0, 255, 255]);
    // Never up, and never to nothing.
    expect(compressGif(src, { ...LOSSLESS, width: 500 }).width).toBe(90);
    expect(compressGif(src, { ...LOSSLESS, width: 0 }).width).toBe(1);
  });

  test("the colour limit is respected", async () => {
    const src = await photoGif(4);
    const out = compressGif(src, { strength: 0, colours: 8, skip: 0 });
    const colours = new Set<number>();
    for (const s of timeline(out.bytes).shots) for (const w of new Uint32Array(s.rgba.buffer)) colours.add(w);
    expect(colours.size).toBeLessThanOrEqual(8);
    expect(colours.size).toBeGreaterThan(4);
  });

  test("odd inputs: tiny, single-frame, interlaced, offset, cut short", async () => {
    const one = buildGif({ width: 1, height: 1, palette: RGBW, frames: [{ width: 1, height: 1, pixels: 2 }] });
    expect(compare(one, compressGif(one, BALANCED).bytes)).toMatchObject({ worst: 0, alpha: 0 });

    const rows = Uint8Array.from({ length: 16 * 16 }, (_, i) => Math.floor(i / 16) % 4);
    const odd = buildGif({
      width: 20,
      height: 20,
      palette: RGBW,
      loop: 0,
      // Starts away from the corner, so part of the canvas is never painted.
      frames: [{ x: 3, y: 2, width: 16, height: 16, pixels: rows, interlaced: true }, { x: 15, y: 15, width: 10, height: 10, pixels: 1 }],
    });
    expect(compare(odd, compressGif(odd, BALANCED).bytes)).toMatchObject({ worst: 0, alpha: 0 });

    const photo = await photoGif(6);
    const cut = photo.subarray(0, Math.floor(photo.length * 0.6));
    const out = parseGif(compressGif(cut, BALANCED).bytes);
    expect(out.truncated).toBe(false);
    expect(out.frames.length).toBe(parseGif(cut).frames.length);
  });

  test("random pictures come back exactly from the LZW writer", () => {
    // Long enough to fill and restart the dictionary, for every table size.
    let seed = 3;
    const random = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) >> 8;
    for (const colours of [2, 3, 5, 17, 100, 255, 256]) {
      const palette = Array.from({ length: colours }, (_, i) => [i, (i * 37) & 255, (i * 91) & 255]);
      const frames = [0, 1].map(() => ({
        width: 173,
        height: 131,
        pixels: Uint8Array.from({ length: 173 * 131 }, (_, i) => (i % 173 < 60 ? 0 : random() % colours)),
      }));
      const src = buildGif({ width: 173, height: 131, palette, loop: 0, frames });
      expect(compare(src, compressGif(src, LOSSLESS).bytes), `${colours} colours`).toMatchObject({ worst: 0, alpha: 0 });
    }
  });
});

// ---- The page ------------------------------------------------------------

const pick = (page: Page, name: string, buffer: Buffer, mimeType = "image/gif") =>
  page.locator("#file-input").setInputFiles({ name, mimeType, buffer });
const button = (page: Page, name: string | RegExp) => page.getByRole("button", { name });
const title = (page: Page) => page.locator("#done-title");

test("compresses, previews and downloads a smaller GIF without leaving the site", async ({ page, baseURL }) => {
  const origins = watchOrigins(page, baseURL!);
  const src = await photoGif(12, 240, 180);
  await openTool(page, "/gif-compressor/");
  await pick(page, "holiday.clip.gif", src);
  await expect(page.locator("#file-name")).toHaveText("holiday.clip.gif");
  await expect(page.locator("#file-sub")).toContainText("240 × 180");
  await expect(page.locator("#file-detail")).toHaveText("12 frames · 0.96 s");
  await expect(page.getByRole("radio", { name: /Balanced/ })).toBeChecked();

  await button(page, "Compress GIF").click();
  await expect(title(page)).toHaveText(/^\d+% smaller$/);
  const download = page.waitForEvent("download");
  await button(page, "Download GIF").click();
  const file = await download;
  expect(file.suggestedFilename()).toBe("holiday.clip-compressed.gif");
  const out = await downloadBytes(file);

  const result = compare(src, out);
  expect(result.sameLength).toBe(true);
  expect(result.alpha).toBe(0);
  expect(result.mean).toBeLessThan(8);
  const saved = Math.floor((1 - out.length / src.length) * 100);
  expect(saved).toBeGreaterThan(20);
  await expect(title(page)).toHaveText(`${saved}% smaller`);

  // The browser's own decoder accepts it, and the toggle swaps the two pictures.
  const natural = (id: string) => page.locator(id).evaluate((i: HTMLImageElement) => [i.naturalWidth, i.naturalHeight]);
  await expect.poll(() => natural("#img-after")).toEqual([240, 180]);
  await expect(page.locator("#img-after")).toBeVisible();
  await expect(page.locator("#img-before")).toBeHidden();
  await button(page, /^Before/).click();
  await expect(page.locator("#img-before")).toBeVisible();
  await expect(page.locator("#img-after")).toBeHidden();
  origins.assertNoneOffOrigin();
});

test("the browser draws the output as our own reader does", async ({ page }) => {
  // Our reader could share a mistake with our writer. Chromium and WebKit can't.
  await openTool(page, "/gif-compressor/");
  const src = await photoGif(3, 200, 150);
  for (const options of [LOSSLESS, BALANCED, { ...STRONG, width: 120 }]) {
    const out = compressGif(src, options);
    const first = timeline(out.bytes).shots[0].rgba;
    const drawn = await page.evaluate(async (b64) => {
      const img = new Image();
      img.src = "data:image/gif;base64," + b64;
      await img.decode();
      const c = document.createElement("canvas");
      c.width = img.naturalWidth;
      c.height = img.naturalHeight;
      const ctx = c.getContext("2d")!;
      ctx.drawImage(img, 0, 0);
      return Array.from(ctx.getImageData(0, 0, c.width, c.height).data);
    }, Buffer.from(out.bytes).toString("base64"));
    expect(drawn.length).toBe(first.length);
    expect(drawn.reduce((most, v, i) => Math.max(most, Math.abs(v - first[i])), 0)).toBe(0);
  }
});

test("settings: size, frames, presets and fine-tuning reach the file", async ({ page }) => {
  const src = await photoGif(10, 200, 100);
  await openTool(page, "/gif-compressor/");
  await pick(page, "a.gif", src);
  await page.getByRole("radio", { name: /Strong/ }).check();
  await page.locator("summary", { hasText: "Fine-tune" }).click();
  await expect(page.locator("#strength")).toHaveValue("60");
  await expect(page.getByLabel("Colours")).toHaveValue("128");
  await page.getByLabel("Colours").selectOption("16");
  await expect(page.locator('input[name="preset"]:checked')).toHaveCount(0);
  await page.getByLabel("Frames").selectOption("2");
  await page.getByLabel("Size", { exact: true }).selectOption("custom");
  await page.getByLabel("Width in pixels").fill("900");
  await button(page, "Compress GIF").click();
  await expect(page.getByRole("alert").filter({ hasText: "from 1 to 200" })).toBeVisible();
  await page.getByLabel("Width in pixels").fill("80");
  await page.keyboard.press("Enter");
  await expect(title(page)).toHaveText(/% smaller$/);
  await expect(page.locator("#done-detail")).toHaveText("80 × 40 · 5 of 10 frames, same length");

  const download = page.waitForEvent("download");
  await button(page, "Download GIF").click();
  const gif = parseGif(await downloadBytes(await download));
  expect([gif.width, gif.height, gif.frames.length]).toEqual([80, 40, 5]);
  expect(durationMs(gif)).toBe(10 * playbackMs(8));

  // Going back keeps the choices and starts again from the original.
  await button(page, "Change settings").click();
  await expect(page.getByLabel("Width in pixels")).toHaveValue("80");
  await expect(page.locator("#file-sub")).toContainText("200 × 100");
});

test("says so when nothing was gained, and offers no download", async ({ page }) => {
  // Its own output, once more: there is nothing left to tidy.
  const tight = Buffer.from(compressGif(threeColourGif(), LOSSLESS).bytes);
  await openTool(page, "/gif-compressor/");
  await pick(page, "tight.gif", tight);
  await page.getByRole("radio", { name: /Lossless/ }).check();
  await button(page, "Compress GIF").click();
  await expect(title(page)).toHaveText("These settings don't make it smaller");
  await expect(page.locator("#advice")).toContainText("already well compressed");
  await expect(button(page, "Download GIF")).toBeHidden();
  await expect(page.locator("#compare")).toBeHidden();
  await button(page, "Change settings").click();
  await expect(button(page, "Compress GIF")).toBeVisible();
});

test("cancel stops the work and keeps the file; another GIF starts clean", async ({ page }) => {
  await openTool(page, "/gif-compressor/");
  // Big enough that it can't finish before the click.
  await pick(page, "long.gif", await photoGif(30, 800, 600));
  await button(page, "Compress GIF").click();
  await button(page, "Cancel").click();
  await expect(page.locator("#file-name")).toHaveText("long.gif");
  await expect(button(page, "Compress GIF")).toBeVisible();
  await page.waitForTimeout(500);
  await expect(page.locator("#state-done")).toBeHidden();

  // A different file arriving mid-job replaces it, and the old job never reports.
  await button(page, "Compress GIF").click();
  await pick(page, "other.gif", threeColourGif());
  await expect(page.locator("#file-name")).toHaveText("other.gif");
  await page.waitForTimeout(500);
  await expect(page.locator("#state-ready")).toBeVisible();

  await button(page, "Remove this GIF").click();
  await expect(page.locator("#browse-btn")).toBeFocused();
  await pick(page, "small.gif", await photoGif(4));
  await button(page, "Compress GIF").click();
  await expect(title(page)).toHaveText(/smaller$/);
  await button(page, "Compress another GIF").click();
  await expect(page.locator("#dropzone")).toBeVisible();
  await expect(page.locator("#img-after")).not.toHaveAttribute("src", /./);
});

test("wrong, damaged and renamed files get a plain answer", async ({ page }) => {
  await openTool(page, "/gif-compressor/");
  const webp = Buffer.concat([Buffer.from("RIFF\x10\0\0\0WEBPVP8 "), Buffer.alloc(20)]);
  const cases: [string, Buffer, string][] = [
    ["cat.gif", webp, "really a WebP image"],
    ["clip.gif", Buffer.from("\0\0\0\x18ftypmp42\0\0\0\0\0\0\0\0"), "really a video"],
    ["notes.gif", Buffer.from("just some text, long enough to read"), "doesn't contain a GIF"],
    ["empty.gif", Buffer.alloc(0), "doesn't contain a GIF"],
    ["header.gif", threeColourGif().subarray(0, 30), "is damaged"],
    ["huge.gif", buildGif({ width: 9000, height: 9000, palette: RGBW, frames: [{ width: 4, height: 4, pixels: 0 }] }), "more pixels"],
    ["big.gif", buildGif({ width: 5000, height: 4000, palette: RGBW, frames: [{ width: 4, height: 4, pixels: 0 }] }), "5000 × 4000"],
  ];
  for (const [name, bytes, message] of cases) {
    await pick(page, name, bytes);
    await expect(page.locator("#err-message"), name).toContainText(message);
    await expect(page.locator("#err-message")).not.toContainText(/Error|undefined/);
  }
  // A cut-off file is usable, with a warning.
  const photo = await photoGif(6);
  await pick(page, "cut.gif", photo.subarray(0, Math.floor(photo.length * 0.7)));
  await expect(page.locator("#file-notice")).toContainText("cut short");
});

test("works from the keyboard, and with reduced motion the preview waits", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await openTool(page, "/gif-compressor/");
  await page.locator("#browse-btn").focus();
  const chooser = page.waitForEvent("filechooser");
  await page.keyboard.press("Enter");
  await (await chooser).setFiles({ name: "k.gif", mimeType: "image/gif", buffer: await photoGif(4) });
  await expect(page.locator("#widget-title")).toBeFocused();
  await expect(page.locator("#thumb img")).toHaveCount(0);
  await page.getByRole("radio", { name: /Balanced/ }).focus();
  await page.keyboard.press("ArrowRight");
  await expect(page.getByRole("radio", { name: /Strong/ })).toBeChecked();
  await button(page, "Compress GIF").focus();
  await page.keyboard.press("Enter");
  await expect(title(page)).toHaveText(/smaller$/);
  await expect(page.locator("#img-after")).not.toHaveAttribute("src", /./);
  await button(page, "Play the preview").click();
  await expect(page.locator("#img-after")).toHaveAttribute("src", /^blob:/);
});

test("nothing heavy loads before a file is picked", async ({ page }) => {
  const scripts: string[] = [];
  page.on("request", (r) => r.resourceType() === "script" && scripts.push(r.url()));
  await openTool(page, "/gif-compressor/");
  await page.waitForLoadState("networkidle");
  expect(scripts.join(" ")).not.toMatch(/gifCompress|\/gif\./);
  const sideways = async () => page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  await page.setViewportSize({ width: 375, height: 800 });
  expect(await sideways()).toBeLessThanOrEqual(0);
});

test("a part that didn't load, a damaged file and the wrong type are told apart", async ({ page }) => {
  await openTool(page, "/gif-compressor/");
  const heading = page.locator("#err-title");
  const text = page.locator("#err-message");
  const markup = "<img src=x onerror=window.pwned=1>.gif";

  // The type is known without the reader, so it doesn't need the connection.
  await page.route(/^https?:/, (r) => r.abort());
  await pick(page, "photo.gif", Buffer.from("\x89PNG\r\n\x1a\n and more", "latin1"));
  await expect(heading).toHaveText("That isn't a GIF");
  await expect(heading).toBeFocused();
  await pick(page, "cat.gif", threeColourGif());
  await expect(heading).toHaveText("Part of this tool didn't load");
  await expect(text).not.toContainText("damaged");

  await page.unroute(/^https?:/);
  await openTool(page, "/gif-compressor/");
  await pick(page, markup, threeColourGif().subarray(0, 30));
  await expect(heading).toHaveText("We couldn't read that GIF");
  await expect(text).toContainText(`${markup} is damaged`);
  await expect(page.locator("#state-error img")).toHaveCount(0);
  expect(await page.evaluate(() => (window as { pwned?: number }).pwned)).toBeUndefined();
  await expect(button(page, "Change settings")).toBeHidden();

  // The compressor is fetched later still. Its failure keeps the file.
  await pick(page, "cat.gif", await photoGif(4));
  await page.route(/worker/, (r) => r.abort());
  await button(page, "Compress GIF").click();
  await expect(heading).toHaveText("Part of this tool didn't load");
  await page.unroute(/worker/);
  await button(page, "Change settings").click();
  await expect(page.locator("#file-name")).toHaveText("cat.gif");
});

for (const [memory, says] of [
  [true, "ran out of memory"],
  [false, "something in it stopped the compressor"],
] as const) {
  test(`a compressor that gives up says why: ${memory ? "memory" : "the file"}`, async ({ page }) => {
    await page.route(/gifCompress\.worker/, (r) =>
      r.fulfill({
        contentType: "text/javascript",
        body: `onmessage = () => postMessage({ type: "error", memory: ${memory} });`,
      }),
    );
    await openTool(page, "/gif-compressor/");
    await pick(page, "cat.gif", threeColourGif());
    await button(page, "Compress GIF").click();
    await expect(page.locator("#err-title")).toHaveText("We couldn't compress that GIF");
    await expect(page.locator("#err-message")).toContainText(says);
  });
}

test("the pixel limit shown is the one that's kept to", async ({ page }) => {
  await openTool(page, "/gif-compressor/");
  await expect(page.locator("#dz-hint")).toContainText("16 million pixels, such as 4000 × 4000");
  // A small frame on a large canvas, so the files stay tiny.
  const canvas = (width: number, height: number) =>
    buildGif({ width, height, palette: RGBW, frames: [{ width: 4, height: 4, pixels: 0 }] });
  await pick(page, "over.gif", canvas(4001, 4000));
  await expect(page.locator("#err-title")).toHaveText("That GIF is too large");
  await expect(page.locator("#err-message")).toContainText("4001 × 4000");
  await expect(page.locator("#err-message")).toContainText("The limit is 16 million");
  await pick(page, "exact.gif", canvas(4000, 4000));
  await expect(page.locator("#file-sub")).toContainText("4000 × 4000");
});

test("nothing is called lossless once the picture is resized or loses frames", async ({ page }) => {
  await openTool(page, "/gif-compressor/");
  // Every frame stored whole, so there is something for Lossless to save.
  await pick(page, "cat.gif", await photoGif(6, 200, 100));
  const lossless = page.locator('input[name="preset"][value="lossless"]');
  const settings = page.locator("#settings");
  await lossless.check();
  await expect(settings).toContainText("Lossless");
  const size = page.getByLabel("Size", { exact: true });

  await size.selectOption("0.5");
  await expect(settings).not.toContainText(/lossless|same picture/i);
  await expect(lossless).toBeChecked();
  await button(page, "Compress GIF").click();
  await expect(title(page)).toHaveText(/smaller$/);
  await expect(page.locator("#widget")).toContainText("100 × 50");
  await expect(page.locator("#state-done")).not.toContainText(/lossless|no colours changed/i);

  await button(page, "Change settings").click();
  await size.selectOption("1");
  await expect(settings).toContainText("Lossless");
  await page.getByLabel("Frames").selectOption("2");
  await expect(settings).not.toContainText(/lossless|same picture/i);
  await page.getByLabel("Frames").selectOption("0");
  await size.selectOption("custom");
  await page.getByLabel("Width in pixels").fill("200");
  await expect(settings).toContainText("Lossless");
});
