// /gif-to-mp4/: the checks are on the file that comes out. Its boxes are parsed
// here in Node, and it is played back in the browser and compared with what the
// GIF looks like at the same moment.
//
// The encoder belongs to the browser, and not every build has one. Where there
// is none, each conversion test checks for the plain "can't do it" message
// instead, so a pass always means something was asserted.

import { chromium, expect, test, type Page } from "@playwright/test";
import { downloadBytes, openTool, watchOrigins } from "./helpers";
import { buildGif, photoGif, RGBW, threeColourGif } from "./gif-fixtures";
import { composeFrames, parseGif } from "../src/lib/gif";
import { bitrateFor, codecsFor, holds, isSeeThrough, videoSize } from "../src/lib/gifToMp4";

const PAGE = "/gif-to-mp4/";
const GREYS = [
  [0, 0, 0],
  [255, 255, 255],
  [128, 128, 128],
  [200, 30, 30],
];

/** Frames of one flat colour each, as [palette index, delay in hundredths]. */
const flat = (frames: number[][], width = 160, height = 120, palette = GREYS) =>
  buildGif({
    width,
    height,
    palette,
    loop: 0,
    frames: frames.map(([pixels, delay]) => ({ width, height, pixels, delay })),
  });

// ---- Reading the MP4 ------------------------------------------------------

interface Mp4 {
  order: string[];
  codec: string;
  width: number;
  height: number;
  samples: number;
  /** Per-sample durations in ms. */
  durations: number[];
  /** Whole length according to the movie header, in ms. */
  length: number;
  tracks: number;
  nclx: number[];
}

function readMp4(bytes: Uint8Array): Mp4 {
  const b = Buffer.from(bytes);
  const walk = (from: number, to: number) => {
    const out: { type: string; at: number; end: number }[] = [];
    for (let p = from; p + 8 <= to; ) {
      const size = b.readUInt32BE(p);
      expect(size, "box size").toBeGreaterThanOrEqual(8);
      expect(p + size, "box fits its parent").toBeLessThanOrEqual(to);
      out.push({ type: b.toString("latin1", p + 4, p + 8), at: p + 8, end: p + size });
      p += size;
    }
    return out;
  };
  const top = walk(0, b.length);
  const find = (path: string[]) => {
    let boxes = top;
    let hit = { at: 0, end: 0 };
    for (const type of path) {
      const next = boxes.find((x) => x.type === type);
      if (!next) throw new Error(`no ${path.join("/")}`);
      hit = next;
      if (type !== path[path.length - 1]) boxes = walk(next.at, next.end);
    }
    return hit;
  };
  const moov = find(["moov"]);
  const stbl = ["moov", "trak", "mdia", "minf", "stbl"];
  const mvhd = find(["moov", "mvhd"]).at;
  const wide = b[mvhd] === 1;
  const length = wide
    ? (Number(b.readBigUInt64BE(mvhd + 24)) * 1000) / b.readUInt32BE(mvhd + 20)
    : (b.readUInt32BE(mvhd + 16) * 1000) / b.readUInt32BE(mvhd + 12);
  const mdhd = find(["moov", "trak", "mdia", "mdhd"]).at;
  const scale = b.readUInt32BE(mdhd + (b[mdhd] === 1 ? 20 : 12));
  const stsd = find([...stbl, "stsd"]).at + 8;
  const entryEnd = stsd + b.readUInt32BE(stsd);
  const colr = walk(stsd + 86, entryEnd).find((x) => x.type === "colr")!;
  const stts = find([...stbl, "stts"]).at;
  const durations: number[] = [];
  for (let i = 0; i < b.readUInt32BE(stts + 4); i++) {
    const p = stts + 8 + i * 8;
    for (let n = 0; n < b.readUInt32BE(p); n++)
      durations.push(+((b.readUInt32BE(p + 4) * 1000) / scale).toFixed(1));
  }
  return {
    order: top.map((x) => x.type),
    codec: b.toString("latin1", stsd + 4, stsd + 8),
    width: b.readUInt16BE(stsd + 32),
    height: b.readUInt16BE(stsd + 34),
    samples: b.readUInt32BE(find([...stbl, "stsz"]).at + 8),
    durations,
    length,
    tracks: walk(moov.at, moov.end).filter((x) => x.type === "trak").length,
    nclx: [0, 2, 4].map((o) => b.readUInt16BE(colr.at + 4 + o)).concat(b[colr.at + 10]),
  };
}

/** Pictures the browser shows at each time (ms), as RGBA. */
async function play(page: Page, bytes: Uint8Array, times: number[]) {
  const out = await page.evaluate(
    async ({ b64, times }) => {
      const data = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const video = document.createElement("video");
      video.muted = true;
      video.playsInline = true;
      video.src = URL.createObjectURL(new Blob([data], { type: "video/mp4" }));
      document.body.append(video);
      await new Promise((ok, bad) => {
        video.onloadeddata = ok;
        video.onerror = () => bad(new Error(video.error?.message));
      });
      const canvas = document.createElement("canvas");
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
      const frames: string[] = [];
      for (const t of times) {
        const seeked = new Promise((ok) => (video.onseeked = ok));
        video.currentTime = t / 1000;
        await seeked;
        // The new picture can land a moment after `seeked`.
        await new Promise((ok) => setTimeout(ok, 80));
        ctx.drawImage(video, 0, 0);
        const px = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
        let s = "";
        for (let i = 0; i < px.length; i += 8192)
          s += String.fromCharCode(...px.subarray(i, i + 8192));
        frames.push(btoa(s));
      }
      video.remove();
      return { duration: video.duration * 1000, w: canvas.width, h: canvas.height, frames };
    },
    { b64: Buffer.from(bytes).toString("base64"), times },
  );
  return { ...out, frames: out.frames.map((f) => Buffer.from(f, "base64")) };
}

const pixel = (rgba: Buffer, width: number, x: number, y: number) =>
  [...rgba.subarray((y * width + x) * 4, (y * width + x) * 4 + 3)];

function near(got: number[], want: number[], within = 16) {
  got.forEach((v, i) =>
    expect(Math.abs(v - want[i]), `got ${got}, want ${want}`).toBeLessThanOrEqual(within),
  );
}

/** Mean difference per channel between a GIF frame and a video frame. */
function meanError(gif: Uint8ClampedArray, gifWidth: number, video: Buffer, videoWidth: number) {
  let sum = 0;
  const height = gif.length / 4 / gifWidth;
  for (let y = 0; y < height; y++)
    for (let x = 0; x < gifWidth; x++)
      for (let k = 0; k < 3; k++)
        sum += Math.abs(gif[(y * gifWidth + x) * 4 + k] - video[(y * videoWidth + x) * 4 + k]);
  return sum / (gifWidth * height * 3);
}

// ---- Driving the page -----------------------------------------------------

const pick = (page: Page, buffer: Buffer, name = "cat.gif", mimeType = "image/gif") =>
  page.setInputFiles("#file-input", { name, mimeType, buffer });

/** False, with the message checked, when this browser has no encoder. */
async function canConvert(page: Page): Promise<boolean> {
  if (await page.locator("#state-unsupported").isHidden()) return true;
  await expect(page.locator("#state-unsupported")).toContainText("can’t make MP4 videos");
  await expect(page.locator("#dropzone")).toBeHidden();
  return false;
}

async function save(page: Page) {
  await expect(page.locator("#state-done")).toBeVisible();
  const waiting = page.waitForEvent("download");
  await page.click("#download-btn");
  const download = await waiting;
  return { name: download.suggestedFilename(), bytes: await downloadBytes(download) };
}

async function convert(page: Page, gif: Buffer, name?: string) {
  await pick(page, gif, name);
  await expect(page.locator("#convert-btn")).toBeEnabled();
  await page.click("#convert-btn");
  return save(page);
}

// ---- The file -------------------------------------------------------------

test("keeps every frame's own time, including a long last one", async ({ page, baseURL }) => {
  const origins = watchOrigins(page, baseURL!);
  await openTool(page, PAGE);
  if (!(await canConvert(page))) return;

  // 70, 300, 20, 1500, 110 and 2000 ms, then 0, which browsers play as 100.
  const { name, bytes } = await convert(
    page,
    flat([[0, 7], [1, 30], [2, 2], [3, 150], [1, 11], [0, 200], [2, 0]]),
    "holiday clip.gif",
  );
  expect(name).toBe("holiday clip.mp4");

  const mp4 = readMp4(bytes);
  expect(mp4.order).toEqual(["ftyp", "moov", "mdat"]); // index first
  expect(mp4.codec).toBe("avc1");
  expect(mp4.tracks).toBe(1);
  expect([mp4.width, mp4.height]).toEqual([160, 120]);
  expect(mp4.nclx).toEqual([1, 13, 1, 0]); // BT.709, sRGB curve, limited range
  // Long holds are split, and the last frame always is.
  expect(mp4.durations).toEqual([70, 300, 20, 500, 500, 500, 110, 500, 500, 500, 500, 50, 50]);
  expect(mp4.samples).toBe(mp4.durations.length);
  expect(mp4.length).toBeCloseTo(4100, 0);

  const at = [35, 220, 380, 1100, 1945, 3900, 4060];
  const want = [0, 1, 2, 3, 1, 0, 2];
  const shown = await play(page, bytes, at);
  expect(shown.duration).toBeCloseTo(4100, -1);
  want.forEach((c, i) => near(pixel(shown.frames[i], 160, 80, 60), GREYS[c], 8));
  origins.assertNoneOffOrigin();
});

test("the last frame is shown for its full time when the video plays", async ({ page }) => {
  await openTool(page, PAGE);
  if (!(await canConvert(page))) return;
  // Chrome stopped this at 350 ms when the last frame was one long sample.
  const { bytes } = await convert(page, flat([[0, 7], [1, 7], [2, 7], [3, 7], [1, 40]]));
  const b64 = Buffer.from(bytes).toString("base64");
  const ms = await page.evaluate(async (b64) => {
    const v = document.createElement("video");
    v.muted = true;
    v.playsInline = true;
    v.src = `data:video/mp4;base64,${b64}`;
    document.body.append(v);
    await new Promise((ok) => (v.oncanplaythrough = ok));
    const ended = new Promise((ok) => (v.onended = ok));
    const start = performance.now();
    await v.play();
    await ended;
    return performance.now() - start;
  }, b64);
  expect(ms).toBeGreaterThan(600);
});

test("a photo-like GIF looks the same as a video, and is far smaller", async ({ page }) => {
  await openTool(page, PAGE);
  if (!(await canConvert(page))) return;
  const gif = await photoGif(12, 320, 240, 100);
  const { bytes } = await convert(page, gif);
  expect(bytes.length).toBeLessThan(gif.length / 3);

  const parsed = parseGif(gif);
  const picks = [0, 5, 11];
  const shown = await play(page, bytes, picks.map((i) => i * 100 + 40));
  for (const frame of composeFrames(gif, parsed)) {
    const i = picks.indexOf(frame.index);
    if (i < 0) continue;
    // The fixture is noisy on purpose, and noise is what a codec drops first.
    expect(meanError(frame.rgba, 320, shown.frames[i], 320)).toBeLessThan(9);
    // The moving disc is where it should be.
    near(pixel(shown.frames[i], 320, 20 + frame.index * 12, 60), [240, 200, 40], 24);
  }
});

test("red, green and blue survive", async ({ page }) => {
  await openTool(page, PAGE);
  if (!(await canConvert(page))) return;
  const { bytes } = await convert(page, threeColourGif(20, 320, 240));
  const shown = await play(page, bytes, [100, 300, 500]);
  [0, 1, 2].forEach((c) => near(pixel(shown.frames[c], 320, 160, 120), RGBW[c]));
});

test("repeats are part of the file", async ({ page }) => {
  await openTool(page, PAGE);
  if (!(await canConvert(page))) return;
  await pick(page, threeColourGif(20, 160, 120));
  await expect(page.locator("#repeat option").nth(2)).toHaveText("3 times (1.8 s)");
  await page.selectOption("#repeat", "3");
  await page.click("#convert-btn");
  const { bytes } = await save(page);
  const mp4 = readMp4(bytes);
  expect(mp4.length).toBeCloseTo(1800, 0);
  expect(mp4.durations).toEqual([200, 200, 100, 100, 200, 200, 100, 100, 200, 200, 100, 100]);
  const shown = await play(page, bytes, [100, 700, 900, 1700]);
  [0, 0, 1, 2].forEach((c, i) => near(pixel(shown.frames[i], 160, 80, 60), RGBW[c]));
});

test("odd sizes gain an edge pixel, and holes get the chosen colour", async ({ page }) => {
  await openTool(page, PAGE);
  if (!(await canConvert(page))) return;
  // A 161x121 canvas with a green block in the top left, moving to blue.
  const gif = buildGif({
    width: 161,
    height: 121,
    palette: RGBW,
    loop: 0,
    frames: [1, 2].map((pixels) => ({
      width: 60, height: 60, pixels, delay: 20, disposal: 2, transparent: 3,
    })),
  });
  await pick(page, gif);
  await expect(page.locator("#ready-note")).toContainText("162 × 122");
  await expect(page.locator("#background")).toBeVisible();
  await page.fill("#background", "#ff8000");
  await page.click("#convert-btn");
  const { bytes } = await save(page);
  const mp4 = readMp4(bytes);
  expect([mp4.width, mp4.height]).toEqual([162, 122]);
  const shown = await play(page, bytes, [100]);
  near(pixel(shown.frames[0], 162, 30, 30), [0, 255, 0]);
  near(pixel(shown.frames[0], 162, 161, 121), [255, 128, 0]);
});

test("tiny GIFs are enlarged by a whole number", async ({ page }) => {
  await openTool(page, PAGE);
  if (!(await canConvert(page))) return;
  await pick(page, threeColourGif(20, 10, 12));
  await expect(page.locator("#ready-note")).toContainText("enlarged to 20 × 24");
  await expect(page.locator("#background")).toBeHidden(); // nothing see-through
  await page.click("#convert-btn");
  const { bytes } = await save(page);
  const shown = await play(page, bytes, [100, 300]);
  expect([shown.w, shown.h]).toEqual([20, 24]);
  near(pixel(shown.frames[1], 20, 10, 12), RGBW[1]);
});

test("quality changes the size, and the result can be redone", async ({ page }) => {
  await openTool(page, PAGE);
  if (!(await canConvert(page))) return;
  const gif = await photoGif(10, 320, 240, 100);
  await pick(page, gif);
  await page.selectOption("#quality", "small");
  await page.click("#convert-btn");
  const small = await save(page);
  await page.click("#settings-btn");
  await expect(page.locator("#convert-btn")).toBeEnabled();
  await page.selectOption("#quality", "best");
  await page.click("#convert-btn");
  const best = await save(page);
  expect(best.bytes.length).toBeGreaterThan(small.bytes.length * 1.5);
});

test("a file with its end missing still converts, and says so", async ({ page }) => {
  await openTool(page, PAGE);
  if (!(await canConvert(page))) return;
  const gif = threeColourGif(20, 160, 120);
  await pick(page, gif.subarray(0, gif.length - 2000));
  await expect(page.locator("#ready-note")).toContainText("end of this file is missing");
  await page.click("#convert-btn");
  const { bytes } = await save(page);
  expect(readMp4(bytes).length).toBeCloseTo(600, 0);
});

// ---- The page -------------------------------------------------------------

test("without an encoder it says so before a file is chosen", async ({ page }) => {
  await page.addInitScript(() => {
    // @ts-expect-error removing a built-in, to stand in for an older browser
    delete window.VideoEncoder;
  });
  await openTool(page, PAGE);
  const box = page.locator("#state-unsupported");
  await expect(box).toBeVisible();
  await expect(box).toContainText("H.264");
  await expect(box).toContainText("Firefox 162");
  await expect(page.locator("#dropzone")).toBeHidden();
});

test("wrong files get a plain explanation, and the tool recovers", async ({ page }) => {
  await openTool(page, PAGE);
  if (!(await canConvert(page))) return;
  const wide = flat([[0, 10], [1, 10]], 2000, 4);
  const cases: [Buffer, string, string, string][] = [
    [Buffer.from("\x89PNG\r\n\x1a\n and more"), "photo.gif", "image/gif", "isn’t a GIF"],
    [Buffer.from("....ftypmp42"), "clip.mp4", "video/mp4", "already a video"],
    [threeColourGif().subarray(0, 40), "cut.gif", "image/gif", "no pictures"],
    [flat([[0, 10]]), "still.gif", "image/gif", "doesn’t move"],
    [wide, "ruler.gif", "image/gif", "wrong shape"],
  ];
  for (const [buffer, name, type, text] of cases) {
    await pick(page, buffer, name, type);
    await expect(page.locator("#err-title")).toContainText(text);
    await expect(page.locator("#state-error")).toBeVisible();
  }
  const chooser = page.waitForEvent("filechooser");
  await page.click("#error-btn");
  await chooser;
  await expect(page.locator("#dropzone")).toBeVisible();
  await convert(page, threeColourGif());
});

test("cancel, replace mid-job, and start over", async ({ page }) => {
  await openTool(page, PAGE);
  if (!(await canConvert(page))) return;
  // Long enough to still be running when the buttons are pressed.
  const slow = buildGif({
    width: 1920,
    height: 1080,
    palette: RGBW,
    frames: Array.from({ length: 400 }, (_, i) => ({
      x: i * 4, y: i, width: 64, height: 48, pixels: i % 4, delay: 5,
    })),
  });

  await pick(page, slow, "slow.gif");
  await page.click("#convert-btn");
  await expect(page.locator("#state-processing")).toBeVisible();
  await page.click("#cancel-btn");
  await expect(page.locator("#file-name")).toHaveText("slow.gif");
  await expect(page.locator("#convert-btn")).toBeEnabled();

  await page.click("#convert-btn");
  await expect(page.locator("#state-processing")).toBeVisible();
  await pick(page, threeColourGif(20, 160, 120), "quick.gif");
  await expect(page.locator("#file-name")).toHaveText("quick.gif");
  await page.click("#convert-btn");
  const { name, bytes } = await save(page);
  expect(name).toBe("quick.mp4");
  expect(readMp4(bytes).length).toBeCloseTo(600, 0);

  await page.click("#another-btn");
  await expect(page.locator("#dropzone")).toBeVisible();
  await expect(page.locator("#preview")).not.toHaveAttribute("src");
});

test("the converter is only fetched once a file is chosen", async ({ page }) => {
  const scripts: string[] = [];
  page.on("request", (r) => {
    if (/\.js($|\?)/.test(r.url())) scripts.push(r.url());
  });
  await openTool(page, PAGE);
  expect(scripts.filter((u) => /worker/i.test(u))).toEqual([]);
  if (!(await canConvert(page))) return;
  await pick(page, threeColourGif());
  await expect(page.locator("#convert-btn")).toBeEnabled();
  expect(scripts.some((u) => /worker/i.test(u))).toBe(true);
});

// ---- The rules ------------------------------------------------------------

test.describe("rules", () => {
  test.skip(({ browserName }) => browserName !== "chromium", "no browser involved");

  test("sizes", () => {
    expect(videoSize(480, 270)).toEqual({ scale: 1, width: 480, height: 270 });
    expect(videoSize(321, 241)).toEqual({ scale: 1, width: 322, height: 242 });
    expect(videoSize(1, 1)).toEqual({ scale: 16, width: 16, height: 16 });
    expect(videoSize(4096, 2304).width).toBe(4096);
    expect(() => videoSize(4097, 100)).toThrow("BAD_SHAPE");
    expect(() => videoSize(4096, 4096)).toThrow("BAD_SHAPE");
  });

  test("levels", () => {
    expect(codecsFor({ width: 320, height: 240 }, 10, 1e6)[0]).toBe("avc1.64001e");
    expect(codecsFor({ width: 1280, height: 720 }, 30, 1e6)[0]).toBe("avc1.64001f");
    expect(codecsFor({ width: 1920, height: 1080 }, 50, 1e6)[0]).toBe("avc1.64002a");
    expect(codecsFor({ width: 4096, height: 2304 }, 50, 60e6)[0]).toBe("avc1.640034");
  });

  test("holds", () => {
    expect(holds(100, false)).toEqual([100]);
    expect(holds(100, true)).toEqual([50, 50]);
    expect(holds(1200, false)).toEqual([400, 400, 400]);
  });

  test("the small setting is held to half the GIF's own rate", () => {
    const size = { width: 800, height: 600 };
    expect(bitrateFor(size, 25, "small", 400_000)).toBe(200_000);
    expect(bitrateFor(size, 25, "balanced", 400_000)).toBe(3_000_000);
  });

  test("see-through", () => {
    const solid = threeColourGif();
    expect(isSeeThrough(solid, parseGif(solid))).toBe(false);
    const frame = { width: 64, height: 48, pixels: 0, delay: 10 };
    // Solid, then cleared by a small frame: a hole nobody marked transparent.
    const cleared = buildGif({
      width: 64, height: 48, palette: RGBW,
      frames: [frame, { ...frame, width: 10, height: 10, disposal: 2 }, { ...frame, width: 2, height: 2 }],
    });
    expect(isSeeThrough(cleared, parseGif(cleared))).toBe(true);
  });
});

// The real thing, when it's on this machine: Playwright's Chromium and Google's
// Chrome don't use the same encoder. Headless, with a throwaway profile.
test("works in installed Chrome", async ({ browserName, baseURL }) => {
  test.skip(browserName !== "chromium", "runs once");
  const chrome = await chromium.launch({ channel: "chrome" }).catch(() => null);
  test.skip(!chrome, "Google Chrome isn't installed");
  try {
    const page = await chrome!.newPage({ baseURL });
    await openTool(page, PAGE);
    await expect(page.locator("#state-unsupported")).toBeHidden();
    const { bytes } = await convert(page, flat([[0, 7], [2, 30], [3, 150]]));
    const shown = await play(page, bytes, [35, 200, 1600]);
    expect(shown.duration).toBeCloseTo(1870, -1);
    [0, 2, 3].forEach((c, i) => near(pixel(shown.frames[i], 160, 80, 60), GREYS[c], 8));
  } finally {
    await chrome!.close();
  }
});

test("says so when only the first of several files is used", async ({ page }) => {
  await openTool(page, PAGE);
  if (!(await canConvert(page))) return;
  const files = ["a.gif", "b.gif"].map((name) => ({ name, mimeType: "image/gif", buffer: threeColourGif() }));
  await page.locator("#dropzone").evaluate(
    (zone, list) => {
      const data = new DataTransfer();
      for (const { name, b64 } of list)
        data.items.add(new File([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], name, { type: "image/gif" }));
      zone.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: data }));
    },
    files.map((f) => ({ name: f.name, b64: f.buffer.toString("base64") })),
  );
  await expect(page.locator("#file-name")).toHaveText("a.gif");
  await expect(page.locator("#ready-note")).toContainText("only the first file was opened");
  await pick(page, threeColourGif());
  await expect(page.locator("#file-name")).toHaveText("cat.gif");
  await expect(page.locator("#ready-note")).not.toContainText("only the first");
});
