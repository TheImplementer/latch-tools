// /gif-speed-changer/: only the frame delays may change. The library tests run
// in Node against the parser, our decoder and libvips; the page tests check the
// downloaded file, and in Chromium what ImageDecoder makes of it.

import { expect, test, type Page } from "@playwright/test";
import sharp from "sharp";
import { composeFrames, durationMs, parseGif } from "../src/lib/gif";
import { outputName, planDelays, speedLimits, writeDelays } from "../src/lib/gifSpeed";
import { buildGif, photoGif, RGBW, threeColourGif, type FrameSpec } from "./gif-fixtures";
import { downloadBytes, openTool, watchOrigins } from "./helpers";

const PATH = "/gif-speed-changer/";

/** A 16 × 12 GIF of patches, with the given stored delays. */
const gifWith = (delays: number[], extra: (i: number) => Partial<FrameSpec> = () => ({})) =>
  buildGif({
    width: 16,
    height: 12,
    palette: RGBW,
    loop: 3,
    comment: "keep me",
    frames: delays.map((delay, i) => ({
      x: i % 5,
      y: i % 3,
      width: i ? 6 : 16,
      height: i ? 5 : 12,
      pixels: i % 4,
      delay,
      disposal: i % 4,
      ...extra(i),
    })),
  });

/** GIF87a: no control extensions at all. */
const noTiming = (frames = 4) => {
  const b = gifWith(Array(frames).fill(0), () => ({ noControl: true }));
  b[4] = 0x37;
  return b;
};

const awkward: Record<string, () => Buffer | Promise<Buffer>> = {
  even: () => threeColourGif(10),
  "3 hundredths": () => gifWith(Array(40).fill(3)),
  uneven: () => gifWith([3, 4, 3, 7, 11, 5, 90]),
  "stored 0 and 1": () => gifWith([0, 1, 0, 10, 1, 25]),
  "no control extension": () => noTiming(),
  "some without control": () => gifWith([5, 9, 0, 12, 0], (i) => ({ noControl: i === 2 || i === 4 })),
  photo: () => photoGif(6),
  "cut mid-frame": async () => (await photoGif(6)).subarray(0, -9000),
  "no trailer": () => threeColourGif(7).subarray(0, -1),
};

const pixels = (b: Uint8Array) =>
  Array.from(composeFrames(b, parseGif(b)), (f) => Buffer.from(f.rgba));

/** The file with every delay blanked and inserted extensions taken out. */
function withoutTiming(b: Uint8Array, inserted: Set<number>): Buffer {
  const parts: Uint8Array[] = [];
  let from = 0;
  parseGif(b).frames.forEach((f, i) => {
    if (f.gceOffset === null) return;
    if (inserted.has(i)) {
      parts.push(b.subarray(from, f.gceOffset));
      from = f.gceOffset + 8;
    } else {
      parts.push(b.subarray(from, f.gceOffset + 4));
      from = f.gceOffset + 6;
    }
  });
  parts.push(b.subarray(from));
  return Buffer.concat(parts);
}

test.describe("rewriting delays", () => {
  test.beforeEach(({ browserName }) => {
    test.skip(browserName !== "chromium", "no browser involved, so once is enough");
  });

  for (const [name, make] of Object.entries(awkward)) {
    test(`${name}: length is right and nothing else changes`, async () => {
      const source = new Uint8Array(await make());
      const gif = parseGif(source);
      const { maxSpeed, current } = speedLimits(gif);
      const before = pixels(source);
      const inserted = new Set(gif.frames.flatMap((f, i) => (f.gceOffset === null ? [i] : [])));

      for (const speed of [0.1, 0.25, 0.7, 0.75, 1.1, 1.5, 2, 3, maxSpeed].filter((s) => s <= maxSpeed)) {
        const plan = planDelays(gif, current / speed);
        const out = writeDelays(source, gif, plan.delays);
        const after = parseGif(out);

        expect(after.frames.map((f) => f.delay)).toEqual(plan.delays);
        expect(Math.min(...plan.delays)).toBeGreaterThanOrEqual(2);
        // To the nearest hundredth of a second, however many frames there are.
        expect(Math.abs(durationMs(after) / 10 - current / speed), `${speed}x`).toBeLessThanOrEqual(0.5 + 1e-9);

        const same = pixels(out);
        expect(same).toHaveLength(before.length);
        same.forEach((p, i) => expect(p.equals(before[i]), `${speed}x frame ${i}`).toBe(true));

        expect(out.length).toBe(source.length + inserted.size * 8);
        const a = withoutTiming(source, new Set());
        const b = withoutTiming(out, inserted);
        if (inserted.size) a[4] = 0x39;
        expect(b.equals(a), "every other byte").toBe(true);
        expect(after.loop).toBe(gif.loop);
        expect(after.truncated).toBe(gif.truncated);
      }
    });
  }

  test("libvips reads the same pixels and the new delays", async () => {
    const source = await photoGif(6);
    const gif = parseGif(source);
    const plan = planDelays(gif, speedLimits(gif).current / 1.7);
    const out = Buffer.from(writeDelays(source, gif, plan.delays));
    expect((await sharp(out, { animated: true }).metadata()).delay).toEqual(plan.delays.map((d) => d * 10));
    const raw = (b: Buffer) => sharp(b, { animated: true }).ensureAlpha().raw().toBuffer();
    expect((await raw(out)).equals(await raw(source))).toBe(true);
  });

  test("a stored 0 or 1 counts as the 10 that browsers play", () => {
    const gif = parseGif(gifWith([0, 1, 10, 20]));
    expect(planDelays(gif, 25).delays).toEqual([5, 5, 5, 10]);
    expect(planDelays(gif, 100).delays).toEqual([20, 20, 20, 40]);
  });

  test("rounding is spread out, not piled up", () => {
    const gif = parseGif(gifWith(Array(200).fill(3)));
    const { delays, total } = planDelays(gif, 600 / 0.7);
    expect(total).toBe(857);
    expect(new Set(delays)).toEqual(new Set([4, 5]));
    let at = 0;
    delays.forEach((d, i) => {
      at += d;
      expect(Math.abs(at - ((i + 1) * 857) / 200)).toBeLessThanOrEqual(0.5 + 1e-6);
    });
  });

  test("frames at the minimum take their time from longer ones", () => {
    // 20 quick frames and a two-second hold: 2x can't come from the quick ones.
    const gif = parseGif(gifWith([...Array(20).fill(3), 200]));
    const plan = planDelays(gif, 130);
    expect(plan.total).toBe(130);
    expect(plan.delays.slice(0, 20)).toEqual(Array(20).fill(2));
    expect(plan.delays[20]).toBe(90);
    expect(plan.shifted).toBeGreaterThan(0.05);
    expect(planDelays(parseGif(gifWith([10, 11, 12])), 16).shifted).toBe(0);
  });

  test("delays never pass 65535", () => {
    const gif = parseGif(gifWith([60000, 65535, 10]));
    const plan = planDelays(gif, 1e9);
    expect(Math.max(...plan.delays)).toBe(65535);
    expect(plan.total).toBe(speedLimits(gif).longest);
    const out = parseGif(writeDelays(gifWith([60000, 65535, 10]), gif, plan.delays));
    expect(out.frames.map((f) => f.delay)).toEqual(plan.delays);
  });

  test("random timings always land on the target", () => {
    let seed = 42;
    const rnd = (n: number) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
    for (let round = 0; round < 400; round++) {
      const spread = [3, 12, 300][round % 3];
      const gif = parseGif(gifWith(Array.from({ length: 2 + rnd(40) }, () => rnd(spread))));
      const { shortest, longest } = speedLimits(gif);
      const target = shortest + rnd(longest - shortest + 1);
      const plan = planDelays(gif, target);
      expect(plan.total).toBe(target);
      expect(Math.min(...plan.delays)).toBeGreaterThanOrEqual(2);
    }
  });

  test("file names", () => {
    expect(outputName("cat.gif", 2)).toBe("cat-2x.gif");
    expect(outputName("My.Cat.GIF", 0.5)).toBe("My.Cat-0.5x.gif");
    expect(outputName("cat", 10 / 3)).toBe("cat-3.33x.gif");
  });
});

// ---- The page ----

const add = (page: Page, buffer: Buffer, name = "cat.gif", mimeType = "image/gif") =>
  page.locator("#file-input").setInputFiles({ name, mimeType, buffer });

async function applyAndDownload(page: Page) {
  await page.locator("#apply-btn").click();
  await expect(page.locator("#done-head")).toBeVisible();
  const downloading = page.waitForEvent("download");
  await page.locator("#download-btn").click();
  const download = await downloading;
  return { name: download.suggestedFilename(), bytes: await downloadBytes(download) };
}

/** Frame durations (ms) and pixel hashes as Chromium's own decoder sees them. */
const chromiumFrames = (page: Page, b: Uint8Array) =>
  page.evaluate(async (b64) => {
    const data = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const dec = new ImageDecoder({ data, type: "image/gif", preferAnimation: true });
    await dec.tracks.ready;
    await dec.completed;
    const out: { ms: number; hash: string }[] = [];
    for (let frameIndex = 0; frameIndex < dec.tracks.selectedTrack!.frameCount; frameIndex++) {
      // It counts a frame that was cut short but won't decode it.
      const image = (await dec.decode({ frameIndex }).catch(() => null))?.image;
      if (!image) break;
      const c = new OffscreenCanvas(image.displayWidth, image.displayHeight);
      const ctx = c.getContext("2d")!;
      ctx.drawImage(image, 0, 0);
      const digest = await crypto.subtle.digest("SHA-256", ctx.getImageData(0, 0, c.width, c.height).data);
      out.push({ ms: image.duration! / 1000, hash: Array.from(new Uint8Array(digest)).join() });
    }
    return out;
  }, Buffer.from(b).toString("base64"));

test("speeds a GIF up and downloads it", async ({ page, baseURL }) => {
  const origins = watchOrigins(page, baseURL!);
  const source = await photoGif(6, 160, 120, 80);
  await openTool(page, PATH);
  await add(page, source);

  await expect(page.locator("#file-name")).toHaveText("cat.gif");
  await expect(page.locator("#file-size")).toHaveText(/KB · 160 × 120$/);
  await expect(page.locator("#stat-frames")).toHaveText("6");
  await expect(page.locator("#stat-length")).toHaveText("0.48 s");
  await expect(page.locator("#stat-fps")).toHaveText("12.5");
  await expect(page.locator("#stat-loop")).toHaveText("Forever");
  await expect(page.locator("#apply-btn")).toBeDisabled();

  await page.getByRole("button", { name: "2×", exact: true }).click();
  await expect(page.locator("#stat-length-new")).toHaveText("→ 0.24 s");
  await expect(page.locator("#stat-fps-new")).toHaveText("→ 25");
  await expect(page.locator("#speed-input")).toHaveValue("2");
  await expect(page.locator("#length-input")).toHaveValue("0.24");

  const { name, bytes } = await applyAndDownload(page);
  expect(name).toBe("cat-2x.gif");
  expect(bytes.length).toBe(source.length);
  expect(parseGif(bytes).frames.map((f) => f.delay)).toEqual(Array(6).fill(4));
  pixels(bytes).forEach((p, i) => expect(p.equals(pixels(source)[i])).toBe(true));
  origins.assertNoneOffOrigin();
});

test("Chromium plays the new timing with the same pictures", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "uses Chromium's ImageDecoder");
  await openTool(page, PATH);
  for (const [name, make] of Object.entries(awkward)) {
    const source = new Uint8Array(await make());
    const gif = parseGif(source);
    const { current, maxSpeed } = speedLimits(gif);
    const before = await chromiumFrames(page, source);
    expect(before.length).toBe(gif.frames.length - (name === "cut mid-frame" ? 1 : 0));
    for (const speed of [0.7, maxSpeed]) {
      const plan = planDelays(gif, current / speed);
      const after = await chromiumFrames(page, writeDelays(source, gif, plan.delays));
      expect(after.map((f) => f.hash), `${name} at ${speed}x`).toEqual(before.map((f) => f.hash));
      expect(after.map((f) => f.ms), `${name} at ${speed}x`).toEqual(plan.delays.slice(0, after.length).map((d) => d * 10));
    }
  }
});

test("the preview shows the new file, not the old one", async ({ page }) => {
  await openTool(page, PATH);
  await add(page, threeColourGif(10));
  const preview = () =>
    page.locator("#preview-img").evaluate(async (el: HTMLImageElement) => {
      if (!el.src) return [];
      return Array.from(new Uint8Array(await (await fetch(el.src)).arrayBuffer()));
    });
  await page.getByRole("button", { name: "0.5×", exact: true }).click();
  await expect
    .poll(async () => {
      const b = await preview().catch(() => []);
      return b.length ? parseGif(Uint8Array.from(b)).frames.map((f) => f.delay) : [];
    })
    .toEqual([20, 20, 20]);
  await expect
    .poll(() => page.locator("#preview-img").evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth))
    .toBe(64);
});

test("an exact length, typed", async ({ page }) => {
  await openTool(page, PATH);
  await add(page, gifWith([3, 4, 3, 7, 11, 5, 90]));
  await page.locator("#length-input").fill("2.5");
  await expect(page.locator("#speed-input")).toHaveValue("0.49");
  const { name, bytes } = await applyAndDownload(page);
  expect(name).toBe("cat-0.49x.gif");
  expect(durationMs(parseGif(bytes))).toBe(2500);
});

test("too fast is capped and explained; presets past the limit are off", async ({ page }) => {
  await openTool(page, PATH);
  await add(page, gifWith(Array(20).fill(3)));
  await expect(page.locator("#note")).toContainText("up to 1.5×");
  await expect(page.getByRole("button", { name: "2×", exact: true })).toBeDisabled();
  await expect(page.getByRole("button", { name: "1.5×", exact: true })).toBeEnabled();

  await page.locator("#speed-input").fill("20");
  await expect(page.locator("#note")).toContainText("1.5× is as fast as this GIF can go");
  await page.locator("#speed-input").blur();
  await expect(page.locator("#speed-input")).toHaveValue("1.5");
  const { name, bytes } = await applyAndDownload(page);
  expect(name).toBe("cat-1.5x.gif");
  expect(parseGif(bytes).frames.map((f) => f.delay)).toEqual(Array(20).fill(2));
});

test("a GIF already at 50 FPS can only be slowed down", async ({ page }) => {
  await openTool(page, PATH);
  await add(page, gifWith(Array(10).fill(2)));
  await expect(page.locator("#note")).toContainText("already runs at 50 frames a second");
  await expect(page.locator("#max-btn")).toBeHidden();
  await page.locator("#speed-input").fill("4");
  await expect(page.locator("#apply-btn")).toBeDisabled();
  await page.getByRole("button", { name: "0.5×", exact: true }).click();
  const { bytes } = await applyAndDownload(page);
  expect(parseGif(bytes).frames.map((f) => f.delay)).toEqual(Array(10).fill(4));
});

test("a GIF stored with zero delays gets real ones", async ({ page }) => {
  await openTool(page, PATH);
  await add(page, noTiming(4));
  await expect(page.locator("#stat-length")).toHaveText("0.4 s");
  await page.getByRole("button", { name: "Max 5×" }).click();
  const { bytes } = await applyAndDownload(page);
  expect(Buffer.from(bytes).toString("latin1", 0, 6)).toBe("GIF89a");
  expect(parseGif(bytes).frames.map((f) => f.delay)).toEqual([2, 2, 2, 2]);
});

test("adjust, then start again with the same file", async ({ page }) => {
  await openTool(page, PATH);
  await add(page, threeColourGif(10));
  await page.getByRole("button", { name: "2×", exact: true }).click();
  await page.locator("#apply-btn").click();
  await page.locator("#adjust-btn").click();
  // Pressing the button straight after typing must not save the old preview.
  await page.locator("#speed-input").fill("0.5");
  const { name, bytes } = await applyAndDownload(page);
  expect(name).toBe("cat-0.5x.gif");
  expect(parseGif(bytes).frames.map((f) => f.delay)).toEqual([20, 20, 20]);

  await page.locator("#another-btn").click();
  await expect(page.locator("#dropzone")).toBeVisible();
  await add(page, threeColourGif(10));
  await expect(page.locator("#speed-input")).toHaveValue("1");
  await expect(page.locator("#apply-btn")).toBeDisabled();
});

test("a second file replaces the first, even while it is being read", async ({ page }) => {
  // Hold the first file's read until the second has been opened.
  await page.addInitScript(() => {
    const real = File.prototype.arrayBuffer;
    File.prototype.arrayBuffer = async function () {
      if (this.name === "slow.gif") await new Promise<void>((r) => ((window as any).release = r));
      return real.call(this);
    };
  });
  await openTool(page, PATH);
  await add(page, threeColourGif(50), "slow.gif");
  await expect(page.locator("#state-reading")).toBeVisible();
  await expect(page.locator("#reading-name")).toHaveText("slow.gif");
  await add(page, threeColourGif(10), "second.gif");
  await expect(page.locator("#file-name")).toHaveText("second.gif");
  await page.evaluate(() => (window as any).release());
  await page.waitForTimeout(300);
  await expect(page.locator("#file-name")).toHaveText("second.gif");
  await expect(page.locator("#stat-length")).toHaveText("0.3 s");

  await add(page, threeColourGif(50), "slow.gif");
  await page.locator("#cancel-btn").click();
  await page.evaluate(() => (window as any).release());
  await page.waitForTimeout(300);
  await expect(page.locator("#dropzone")).toBeVisible();
});

test("reduced motion starts paused on the first frame", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await openTool(page, PATH);
  await add(page, threeColourGif(10));
  await expect(page.locator("#preview-img")).toBeHidden();
  await expect(page.locator("#preview-still")).toBeVisible();
  await expect
    .poll(() =>
      page.locator("#preview-still").evaluate((c: HTMLCanvasElement) => Array.from(c.getContext("2d")!.getImageData(9, 9, 1, 1).data)),
    )
    .toEqual([255, 0, 0, 255]);
  await page.locator("#play-btn").click();
  await expect(page.locator("#preview-img")).toBeVisible();
  await expect(page.locator("#play-btn")).toHaveText("Pause preview");
});

const refused: [string, () => Buffer | Promise<Buffer>, string, RegExp][] = [
  ["one frame", () => gifWith([10]), "This GIF has just one frame", /still picture/],
  ["text", () => Buffer.from("not an image at all"), "That file isn't a GIF", /isn't in GIF format/],
  ["empty", () => Buffer.alloc(0), "That file isn't a GIF", /isn't in GIF format/],
  [
    "WebP named .gif",
    () => sharp({ create: { width: 8, height: 8, channels: 3, background: "red" } }).webp().toBuffer(),
    "That file isn't a GIF",
    /really a WebP image/,
  ],
  ["header only", () => threeColourGif().subarray(0, 30), "This GIF can't be read", /damaged or incomplete/],
  ["cut inside frame one", async () => (await photoGif(3)).subarray(0, 2500), "Only one frame could be read", /incomplete/],
];
for (const [name, make, title, message] of refused) {
  test(`refused in plain words: ${name}`, async ({ page }) => {
    await openTool(page, PATH);
    await add(page, await make());
    await expect(page.locator("#err-title")).toHaveText(title);
    await expect(page.locator("#err-message")).toHaveText(message);
    await page.locator("#try-another-btn").click();
    await expect(page.locator("#dropzone")).toBeVisible();
  });
}

test("a truncated GIF still works, with a warning", async ({ page }) => {
  await openTool(page, PATH);
  const cut = (await photoGif(6)).subarray(0, -9000);
  await add(page, cut);
  await expect(page.locator("#file-note")).toContainText("incomplete");
  await page.getByRole("button", { name: "0.5×", exact: true }).click();
  const { bytes } = await applyAndDownload(page);
  expect(bytes.length).toBe(cut.length);
  expect(durationMs(parseGif(bytes))).toBe(2 * durationMs(parseGif(cut)));
});

test("fits a phone, and works from the keyboard", async ({ page, browserName }) => {
  await page.setViewportSize({ width: 375, height: 800 });
  await openTool(page, PATH);
  const overflow = () => page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  expect(await overflow()).toBeLessThanOrEqual(0);

  await page.locator("#browse-btn").focus();
  const choosing = page.waitForEvent("filechooser");
  await page.keyboard.press("Enter");
  await (await choosing).setFiles({
    name: "a-very-long-name-with-no-spaces-that-goes-on-and-on-and-on-and-on-and-on.gif",
    mimeType: "image/gif",
    buffer: await photoGif(6, 900, 200),
  });
  await expect(page.locator("#state-work")).toBeVisible();
  expect(await overflow()).toBeLessThanOrEqual(0);

  // Safari only tabs to buttons when told to, so focus it directly there.
  const preset = page.getByRole("button", { name: "2×", exact: true });
  await preset.focus();
  await page.keyboard.press(browserName === "webkit" ? "Space" : "Enter");
  await expect(preset).toHaveAttribute("aria-pressed", "true");
  await page.locator("#apply-btn").click();
  await expect(page.locator("#download-btn")).toBeFocused();
  expect(await overflow()).toBeLessThanOrEqual(0);
});

test("title, heading and structured data", async ({ page }) => {
  await page.goto(PATH);
  await expect(page).toHaveTitle("GIF Speed Changer: Speed Up or Slow Down GIFs · Latch Tools");
  await expect(page.locator("h1")).toHaveText("GIF speed changer");
  const data = JSON.parse(await page.locator('script[type="application/ld+json"]').first().innerText());
  expect(data["@graph"].map((g: { "@type": string }) => g["@type"])).toEqual([
    "BreadcrumbList",
    "SoftwareApplication",
    "HowTo",
    "FAQPage",
  ]);
});
