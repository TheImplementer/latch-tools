// /gif-to-frames/: a GIF goes in, one picture per frame comes out. The files
// are what matters, so they are decoded with libvips (through sharp) and
// compared with libvips' own reading of the GIF, pixel for pixel.

import { expect, test, type Page } from "@playwright/test";
import JSZip from "jszip";
import sharp from "sharp";
import { buildGif, photoGif, RGBW, threeColourGif } from "./gif-fixtures";
import { downloadBytes, openTool, watchOrigins } from "./helpers";

const PATH = "/gif-to-frames/";

async function choose(page: Page, buffer: Buffer, name = "cat.gif") {
  await page.locator("#file-input").setInputFiles({ name, mimeType: "image/gif", buffer });
}

async function split(page: Page, buffer: Buffer, name = "cat.gif") {
  await choose(page, buffer, name);
  await page.locator("#split-btn").click();
  await expect(page.locator("#state-done")).toBeVisible({ timeout: 60_000 });
}

async function download(page: Page, button = "#download-btn") {
  const waiting = page.waitForEvent("download");
  await page.locator(button).click();
  const d = await waiting;
  return { name: d.suggestedFilename(), bytes: Buffer.from(await downloadBytes(d)) };
}

/** The files in a ZIP, in the order they were put there. */
async function unzip(bytes: Buffer) {
  const zip = await JSZip.loadAsync(bytes);
  const out: { name: string; bytes: Buffer }[] = [];
  for (const f of Object.values(zip.files))
    out.push({ name: f.name, bytes: await f.async("nodebuffer") });
  return out;
}

/** RGBA, with the colour under fully clear pixels zeroed: nobody can see it. */
async function pixels(input: Buffer, page?: number) {
  const { data, info } = await sharp(input, page === undefined ? {} : { page })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  for (let i = 0; i < data.length; i += 4) if (data[i + 3] === 0) data.fill(0, i, i + 4);
  return { data, width: info.width, height: info.height };
}

/**
 * Patches, holes, every disposal method, interlacing and a second palette.
 *
 * The frame that clears itself (disposal 2) has a transparent colour on purpose.
 * Without one, libvips clears to the first palette colour, where browsers clear
 * to transparent, so it could not be the reference here. gif-reader.spec.ts
 * checks that case against Chromium's own decoder.
 */
const ramp = Uint8Array.from({ length: 40 * 30 }, (_, i) => (i * 7 + (i >> 3)) % 4);
const awkwardGif = () =>
  buildGif({
    width: 64,
    height: 48,
    palette: RGBW,
    loop: 0,
    frames: [
      { width: 64, height: 48, pixels: Uint8Array.from({ length: 64 * 48 }, (_, i) => (i >> 4) % 4), transparent: 2, disposal: 1, delay: 20 },
      { x: 4, y: 3, width: 40, height: 30, pixels: ramp, disposal: 2, transparent: 3, interlaced: true, delay: 0 },
      { x: 9, y: 9, width: 40, height: 30, pixels: ramp, disposal: 3, transparent: 1, delay: 5 },
      { x: 10, y: 10, width: 6, height: 5, pixels: 1, disposal: 1, palette: [[9, 8, 7], [70, 80, 90]], delay: 150 },
    ],
  });

test("title, heading, and nothing heavy before a file is chosen", async ({ page }) => {
  const scripts: string[] = [];
  page.on("request", (r) => r.resourceType() === "script" && scripts.push(r.url()));
  await openTool(page, PATH);
  await expect(page).toHaveTitle("GIF to Frames: Split a GIF into PNG or JPG · Latch Tools");
  await expect(page.locator("h1")).toHaveText("Split a GIF into frames");
  expect(scripts.join(" ")).not.toMatch(/jszip|gifFrames/i);
});

for (const [label, make] of [
  ["photo-like", () => photoGif(6, 320, 240)],
  ["transparent and patched", async () => awkwardGif()],
] as const) {
  test(`${label} GIF: every PNG is exactly the frame`, async ({ page, baseURL }) => {
    const origins = watchOrigins(page, baseURL!);
    const gif = await make();
    await openTool(page, PATH);
    await split(page, gif);

    const zip = await download(page);
    expect(zip.name).toBe("cat-frames.zip");
    const files = await unzip(zip.bytes);
    const count = (await sharp(gif).metadata()).pages!;
    expect(files.map((f) => f.name)).toEqual(
      Array.from({ length: count }, (_, i) => `cat-frame-00${i + 1}.png`),
    );
    for (let i = 0; i < count; i++) {
      const ours = await pixels(files[i].bytes);
      const theirs = await pixels(gif, i);
      expect([ours.width, ours.height]).toEqual([theirs.width, theirs.height]);
      expect(ours.data.equals(theirs.data), `frame ${i + 1}`).toBe(true);
    }
    origins.assertNoneOffOrigin();
  });
}

test("shows the facts before splitting, with browser timing", async ({ page }) => {
  await openTool(page, PATH);
  await choose(page, awkwardGif(), "my.holiday.gif");
  await expect(page.locator("#file-name")).toHaveText("my.holiday.gif");
  // 0.2 + a delay of 0, which plays as 0.1, + 0.05 + 1.5.
  await expect(page.locator("#file-sub")).toHaveText(/ · 64 × 48 · 4 frames · 1\.85 s$/);
  await page.locator("#split-btn").click();
  await expect(page.locator(".cell .cap span")).toHaveText(["0.00 s", "0.20 s", "0.30 s", "0.35 s"]);
});

test("JPG fills transparent areas with the chosen colour", async ({ page }) => {
  await openTool(page, PATH);
  await choose(
    page,
    buildGif({
      width: 64,
      height: 32,
      palette: RGBW,
      frames: [
        // Left half clear, right half red.
        { width: 64, height: 32, pixels: Uint8Array.from({ length: 64 * 32 }, (_, i) => (i % 64 < 32 ? 2 : 0)), transparent: 2 },
        { width: 8, height: 8, pixels: 1 },
      ],
    }),
  );
  await expect(page.locator("#bg-row")).toBeHidden();
  await page.locator('input[value="jpg"]').check();
  await page.locator("#bg").fill("#20c0e0");
  await page.locator("#split-btn").click();
  const files = await unzip((await download(page)).bytes);
  expect(files.map((f) => f.name)).toEqual(["cat-frame-001.jpg", "cat-frame-002.jpg"]);
  expect((await sharp(files[0].bytes).metadata()).format).toBe("jpeg");
  const { data } = await pixels(files[0].bytes);
  const at = (x: number, y: number) => [...data.subarray((y * 64 + x) * 4, (y * 64 + x) * 4 + 3)];
  for (const [got, want] of [
    [at(10, 16), [0x20, 0xc0, 0xe0]],
    [at(54, 16), [255, 0, 0]],
  ])
    got.forEach((v, c) => expect(Math.abs(v - want[c])).toBeLessThan(6));
});

test("saves one frame, several, or a ticked run", async ({ page }) => {
  const gif = await photoGif(12, 60, 40);
  await openTool(page, PATH);
  await split(page, gif);
  const cells = page.locator(".cell");
  const label = page.locator("#download-label");
  await expect(label).toHaveText("Download 12 frames · ZIP");

  // The one being looked at, whatever is ticked.
  await cells.nth(4).click();
  await expect(page.locator("#view-pos")).toHaveText("Frame 5 of 12");
  const viewed = await download(page, "#save-one-btn");
  expect(viewed.name).toBe("cat-frame-005.png");
  expect((await pixels(viewed.bytes)).data.equals((await pixels(gif, 4)).data)).toBe(true);

  await page.locator("#none-btn").click();
  await expect(page.locator("#download-btn")).toBeDisabled();

  // One ticked frame is a plain image.
  await cells.nth(2).locator(".tick").click();
  await expect(label).toHaveText("Download frame 3 · PNG");
  const single = await download(page);
  expect(single.name).toBe("cat-frame-003.png");
  expect((await pixels(single.bytes)).data.equals((await pixels(gif, 2)).data)).toBe(true);

  await cells.nth(6).click({ modifiers: ["Shift"] });
  await expect(page.locator("#pick-count")).toHaveText("5 of 12 selected");
  await cells.nth(4).locator(".tick").click();
  const files = await unzip((await download(page)).bytes);
  expect(files.map((f) => f.name.slice(10, 13))).toEqual(["003", "004", "006", "007"]);
});

test("works from the keyboard alone", async ({ page }) => {
  await openTool(page, PATH);
  await split(page, await photoGif(12, 60, 40));
  await page.locator("#none-btn").click();
  const pos = page.locator("#view-pos");
  const focused = page.locator(".cell:focus");

  await page.locator("#frame-1").focus();
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  await expect(pos).toHaveText("Frame 3 of 12");
  await expect(focused).toHaveId("frame-3");
  await page.keyboard.press("Space");
  await expect(page.locator("#frame-3")).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowUp");
  await expect(pos).toHaveText("Frame 3 of 12");
  await page.keyboard.press("End");
  await page.keyboard.press("ArrowRight");
  await expect(focused).toHaveId("frame-12");
  await page.keyboard.press("ControlOrMeta+a");
  await expect(page.locator("#pick-count")).toHaveText("12 of 12 selected");
  // The grid is one tab stop, not twelve.
  expect(await page.locator('.cell[tabindex="0"]').count()).toBe(1);

  // Arrow keys on the viewer's buttons, right through to the disabled end.
  await page.locator("#prev-btn").focus();
  await page.keyboard.press("Home");
  await expect(pos).toHaveText("Frame 1 of 12");
  await expect(page.locator("#prev-btn")).toBeDisabled();
  await page.keyboard.press("ArrowRight");
  await expect(pos).toHaveText("Frame 2 of 12");
});

test("the viewer shows the frame it names", async ({ page }) => {
  await openTool(page, PATH);
  await split(page, threeColourGif());
  for (const [i, colour] of [
    [1, [255, 0, 0]],
    [2, [0, 255, 0]],
    [3, [0, 0, 255]],
  ] as const) {
    if (i > 1) await page.locator("#next-btn").click();
    await expect(page.locator("#stage img")).toHaveAttribute("alt", `Frame ${i}`);
    const seen = await page.locator("#stage img").evaluate((img: HTMLImageElement) => {
      const c = document.createElement("canvas");
      c.width = c.height = 1;
      const ctx = c.getContext("2d")!;
      ctx.drawImage(img, 0, 0);
      return [...ctx.getImageData(0, 0, 1, 1).data.slice(0, 3)];
    });
    expect(seen).toEqual([...colour]);
  }
  await expect(page.locator("#next-btn")).toBeDisabled();
});

test("a still GIF gives one picture", async ({ page }) => {
  const gif = await photoGif(1, 90, 60);
  await openTool(page, PATH);
  await choose(page, gif, "logo.GIF");
  await expect(page.locator("#file-sub")).toContainText("1 frame (still)");
  await expect(page.locator("#split-btn")).toHaveText("Convert to PNG");
  await page.locator("#split-btn").click();
  await expect(page.locator("#done-title")).toHaveText("Your PNG is ready");
  await expect(page.locator("#picker")).toBeHidden();
  const got = await download(page);
  expect(got.name).toBe("logo.png");
  expect((await pixels(got.bytes)).data.equals((await pixels(gif, 0)).data)).toBe(true);
});

test("a file cut short gives the frames that arrived, and says so", async ({ page }) => {
  const gif = threeColourGif(10, 64, 48);
  await openTool(page, PATH);
  // Half way in is the middle of the second frame's pixels.
  await split(page, gif.subarray(0, Math.round(gif.length * 0.5)));
  await expect(page.locator(".cell")).toHaveCount(2);
  await expect(page.locator("#done-note")).toHaveText(
    "This GIF ends early, so part of the file is missing. 2 frames could be read, and the last one is only partly drawn.",
  );
  const files = await unzip((await download(page)).bytes);
  const { data } = await pixels(files[1].bytes);
  expect([...data.subarray(0, 3)]).toEqual([0, 255, 0]); // the part that arrived
  expect([...data.subarray(-4, -1)]).toEqual([255, 0, 0]); // still frame 1

  // Cut right after a frame's header: that frame has no pixels, so it is not
  // offered as a copy of the one before.
  await page.locator("#another-btn").click();
  const header = gif.indexOf(Buffer.from([0x2c, 0, 0, 0, 0, 64, 0, 48, 0]), 60);
  await split(page, gif.subarray(0, header + 12));
  await expect(page.locator("#done-title")).toHaveText("Your PNG is ready");
  await expect(page.locator("#done-note")).toContainText("One frame could be read.");
});

test("files that aren't usable get a plain explanation", async ({ page }) => {
  await openTool(page, PATH);
  const cases: [string, Buffer, string, RegExp][] = [
    ["notes.txt", Buffer.from("hello, not an image"), "That isn't a GIF", /not in GIF format/],
    ["meme.gif", await sharp({ create: { width: 9, height: 9, channels: 3, background: "red" } }).webp().toBuffer(), "That isn't a GIF", /inside it is a WebP image/],
    ["empty.gif", Buffer.alloc(0), "That isn't a GIF", /not in GIF format/],
    ["stub.gif", threeColourGif().subarray(0, 40), "We couldn't read that GIF", /damaged/],
  ];
  for (const [name, bytes, heading, message] of cases) {
    await choose(page, bytes, name);
    await expect(page.locator("#err-title")).toHaveText(heading);
    await expect(page.locator("#err-message")).toHaveText(message);
    await expect(page.locator("#state-error")).toBeVisible();
  }
  // And the page still works afterwards.
  await split(page, threeColourGif());
  await expect(page.locator(".cell")).toHaveCount(3);
});

test("a 100 MB limit is applied before the file is read", async ({ page }) => {
  await openTool(page, PATH);
  await page.evaluate(() => {
    const big = new File([new Uint8Array(1)], "huge.gif", { type: "image/gif" });
    Object.defineProperty(big, "size", { value: 101 * 1024 * 1024 });
    const data = new DataTransfer();
    data.items.add(big);
    // DataTransfer hands back a copy, so give the page the File itself.
    const drop = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(drop, "dataTransfer", { value: { files: [big] } });
    document.getElementById("dropzone")!.dispatchEvent(drop);
  });
  await expect(page.locator("#err-title")).toHaveText("That file is too large");
  await expect(page.locator("#err-message")).toHaveText(/101\.0 MB\. The limit is 100 MB\./);
});

test("hundreds of frames: progress, cancel, then the full set", async ({ page }) => {
  const gif = await photoGif(300, 240, 160, 50);
  await openTool(page, PATH);
  await choose(page, gif, "long.gif");
  await expect(page.locator("#file-sub")).toContainText("300 frames · 15.00 s");

  await page.locator("#split-btn").click();
  await expect(page.locator("#proc-status")).toHaveText(/^[1-9]\d* of 300 frames$/);
  await page.locator("#cancel-btn").click();
  await expect(page.locator("#state-ready")).toBeVisible();
  await page.waitForTimeout(300);
  await expect(page.locator("#state-ready")).toBeVisible();

  await page.locator("#split-btn").click();
  await expect(page.locator(".cell")).toHaveCount(300, { timeout: 90_000 });
  // Only the frame on screen is loaded at full size.
  expect(await page.locator("#stage img").count()).toBe(1);

  await page.locator("#frame-1").focus();
  await page.keyboard.press("End");
  await expect(page.locator("#stage img")).toHaveAttribute("alt", "Frame 300");

  const files = await unzip((await download(page)).bytes);
  expect(files).toHaveLength(300);
  expect([...files.map((f) => f.name)].sort()).toEqual(files.map((f) => f.name));
  for (const i of [0, 149, 299])
    expect((await pixels(files[i].bytes)).data.equals((await pixels(gif, i)).data)).toBe(true);
});

test("a new GIF dropped mid-job replaces the old one", async ({ page }) => {
  await openTool(page, PATH);
  await choose(page, await photoGif(200, 240, 160), "first.gif");
  await page.locator("#split-btn").click();
  await expect(page.locator("#proc-status")).toHaveText(/^[1-9]\d* of 200 frames$/);
  await page.evaluate((b64) => {
    const raw = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const data = new DataTransfer();
    data.items.add(new File([raw], "second.gif", { type: "image/gif" }));
    const drop = new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: data });
    document.getElementById("state-working")!.dispatchEvent(drop);
  }, threeColourGif().toString("base64"));
  await expect(page.locator("#file-name")).toHaveText("second.gif");
  // Long enough for the first job to have finished and shown its own frames.
  await page.waitForTimeout(4000);
  await expect(page.locator("#state-ready")).toBeVisible();
  await page.locator("#split-btn").click();
  await expect(page.locator(".cell")).toHaveCount(3);
  expect((await download(page)).name).toBe("second-frames.zip");
});

test("starting over clears the last GIF", async ({ page }) => {
  await openTool(page, PATH);
  await split(page, threeColourGif());
  await page.locator("#format-btn").click();
  await expect(page.locator("#file-name")).toHaveText("cat.gif");
  await page.locator('input[value="jpg"]').check();
  await page.locator("#split-btn").click();
  await expect(page.locator("#download-label")).toHaveText("Download 3 frames · ZIP");
  await expect(page.locator("#done-sub")).toContainText("JPG");
  await page.locator("#another-btn").click();
  await expect(page.locator("#state-drop")).toBeVisible();
  await split(page, await photoGif(2, 40, 30), "dog.gif");
  await expect(page.locator(".cell")).toHaveCount(2);
  expect((await download(page)).name).toBe("dog-frames.zip");
});

for (const missing of ["Worker", "OffscreenCanvas", "CompressionStream"]) {
  test(`still exact without ${missing}`, async ({ page }) => {
    await page.addInitScript((name) => {
      delete (window as unknown as Record<string, unknown>)[name];
      // These run on the page only if there is no worker to run them in.
      if (name !== "Worker") delete (window as unknown as Record<string, unknown>).Worker;
    }, missing);
    const gif = awkwardGif();
    await openTool(page, PATH);
    await split(page, gif);
    const files = await unzip((await download(page)).bytes);
    for (let i = 0; i < files.length; i++)
      expect((await pixels(files[i].bytes)).data.equals((await pixels(gif, i)).data), `frame ${i + 1}`).toBe(true);
    await page.locator("#format-btn").click();
    await page.locator('input[value="jpg"]').check();
    await page.locator("#split-btn").click();
    expect((await unzip((await download(page)).bytes))).toHaveLength(4);
  });
}

test("fits a 375px phone without sideways scroll", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 800 });
  await openTool(page, PATH);
  await split(page, await photoGif(12, 320, 240), "a-rather-long-file-name-from-a-chat-app-2026-12-22.gif");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
});
