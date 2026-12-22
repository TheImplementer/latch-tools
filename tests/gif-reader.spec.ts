// src/lib/gif.ts against two independent decoders: libvips (through sharp) for
// realistic files, and Chromium's own ImageDecoder for the awkward ones, since
// "what a browser shows" is the definition of right here.

import { expect, test } from "@playwright/test";
import sharp from "sharp";
import { composeFrames, durationMs, GifError, parseGif } from "../src/lib/gif";
import { buildGif, photoGif, RGBW, threeColourGif } from "./gif-fixtures";

const frames = (b: Uint8Array) =>
  Array.from(composeFrames(b, parseGif(b)), (f) => Buffer.from(f.rgba));

test("matches libvips on photo-like frames", async () => {
  const gif = await photoGif(6);
  const ours = frames(gif);
  expect(ours).toHaveLength(6);
  for (let page = 0; page < 6; page++) {
    const theirs = await sharp(gif, { page }).ensureAlpha().raw().toBuffer();
    expect(ours[page].equals(theirs), `frame ${page + 1}`).toBe(true);
  }
});

test("matches Chromium on patches, disposal, transparency and interlacing", async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "uses Chromium's ImageDecoder");
  const ramp = Uint8Array.from({ length: 20 * 17 }, (_, i) => (i * 7 + (i >> 3)) % 4);
  const odd = buildGif({
    width: 32,
    height: 24,
    palette: RGBW,
    loop: 3,
    comment: "hello",
    frames: [
      { width: 32, height: 24, pixels: 0, disposal: 1 },
      { x: 4, y: 3, width: 20, height: 17, pixels: ramp, disposal: 2, interlaced: true },
      { x: 2, y: 2, width: 20, height: 17, pixels: ramp, disposal: 3, transparent: 1 },
      { x: 10, y: 10, width: 6, height: 5, pixels: 1, disposal: 1, palette: [[9, 8, 7], [70, 80, 90]] },
      { x: 28, y: 20, width: 20, height: 17, pixels: ramp, disposal: 0 },
      { width: 3, height: 3, pixels: 3, noControl: true },
    ],
  });
  await page.goto("/");
  const theirs = await page.evaluate(async (b64) => {
    const data = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const dec = new ImageDecoder({ data, type: "image/gif", preferAnimation: true });
    await dec.tracks.ready;
    await dec.completed;
    const out: number[][] = [];
    for (let frameIndex = 0; frameIndex < dec.tracks.selectedTrack!.frameCount; frameIndex++) {
      const { image } = await dec.decode({ frameIndex });
      const c = new OffscreenCanvas(image.displayWidth, image.displayHeight);
      const ctx = c.getContext("2d")!;
      ctx.drawImage(image, 0, 0);
      out.push([...ctx.getImageData(0, 0, c.width, c.height).data]);
    }
    return out;
  }, odd.toString("base64"));
  const ours = frames(odd);
  expect(theirs).toHaveLength(6);
  theirs.forEach((t, i) => expect(ours[i].equals(Buffer.from(t)), `frame ${i + 1}`).toBe(true));
});

test("reads timing and loop settings as a browser plays them", () => {
  const g = parseGif(threeColourGif(4));
  expect([g.width, g.height, g.loop, g.truncated]).toEqual([64, 48, 0, false]);
  expect(durationMs(g)).toBe(120);
  // 0 and 1 hundredths play as a tenth of a second.
  expect(durationMs(parseGif(threeColourGif(0)))).toBe(300);
  expect(durationMs(parseGif(threeColourGif(1)))).toBe(300);
  expect(durationMs(parseGif(threeColourGif(2)))).toBe(60);
});

test("keeps what it can of a file cut short, and refuses what isn't a GIF", async () => {
  const gif = await photoGif(6);
  const cut = gif.subarray(0, Math.floor(gif.length * 0.6));
  const parsed = parseGif(cut);
  expect(parsed.truncated).toBe(true);
  expect(parsed.frames.length).toBeGreaterThan(1);
  expect(parsed.frames.length).toBeLessThan(6);
  expect(() => [...composeFrames(cut, parsed)]).not.toThrow();

  expect(() => parseGif(Buffer.from("not a gif at all"))).toThrow(GifError);
  expect(() => parseGif(gif.subarray(0, 40))).toThrow(GifError);
});

test("random damage never throws anything but a GifError, and never hangs", async () => {
  const gif = await photoGif(4, 60, 40);
  let seed = 42;
  const rnd = (n: number) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
  for (let i = 0; i < 400; i++) {
    const bad = Buffer.from(gif);
    for (let k = 0; k < 6; k++) bad[13 + rnd(bad.length - 13)] = rnd(256);
    try {
      for (const f of composeFrames(bad, parseGif(bad))) expect(f.rgba.length).toBeGreaterThan(0);
    } catch (e) {
      expect(e).toBeInstanceOf(GifError);
    }
  }
});
