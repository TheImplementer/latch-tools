// What every tool with a list of files has in common: which files it takes and
// what it says about the rest, names that stay apart when they're cut, and a
// ZIP button that shows it is busy.

import { expect, test, type Locator, type Page } from "@playwright/test";
import JSZip from "jszip";
import { makeCr2 } from "./canon-raw-fixtures";
import { makeEml } from "./email-fixtures";
import { SECRET_RECT, makeTestPng, makeTextPdf } from "./fixtures";
import { threeColourGif } from "./gif-fixtures";
import { downloadBytes, dragBox, openTool } from "./helpers";
import { PdfBuilder, pattern } from "./image-pdf-fixtures";
import { plainJpeg, plainTiff } from "./photo-fixtures";

type Made = { name: string; mimeType: string; buffer: Buffer };
const file = (name: string, buffer: Uint8Array, mimeType = ""): Made => ({
  name,
  mimeType,
  buffer: Buffer.from(buffer),
});
const el = (page: Page, name: string) =>
  page.locator(`[data-el="${name}"], #${name}`);
const add = (page: Page, ...files: Made[]) =>
  el(page, "file-input").setInputFiles(files);

/** Choose files by name and size alone: these are never opened. */
const choose = (
  page: Page,
  files: { name: string; type?: string; mb?: number; date?: number }[],
  good: Buffer,
) =>
  page.evaluate(
    ([list, b64]) => {
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const data = new DataTransfer();
      for (const { name, type = "image/jpeg", mb, date = 1 } of list)
        data.items.add(
          new File([mb ? new Uint8Array(mb * 1024 * 1024 + 1) : bytes], name, {
            type,
            lastModified: date,
          }),
        );
      const input = document.querySelector<HTMLInputElement>("#file-input")!;
      input.files = data.files;
      input.dispatchEvent(new Event("change", { bubbles: true }));
    },
    [files, good.toString("base64")] as const,
  );

for (const { path, wrong } of [
  { path: "/resize-image/", wrong: "Not an image" },
  { path: "/remove-exif/", wrong: "Not a JPEG, PNG or WebP file" },
]) {
  test(`${path} keeps the good files, and says why the rest were left out`, async ({
    page,
  }) => {
    const good = await plainJpeg();
    await openTool(page, path);
    await choose(
      page,
      [
        { name: "a.jpg" },
        { name: "huge.jpg", mb: 50 },
        { name: "notes.txt", type: "text/plain" },
        { name: "a.jpg" },
        // Another folder's photo, not the same one again.
        { name: "a.jpg", date: 2 },
      ],
      good,
    );
    const rows = page.locator("#filelist .filerow");
    await expect(rows).toHaveCount(2);
    const left = page.locator("#left-out");
    await expect(left.locator("p")).toHaveText("3 of 5 files were left out.");
    await expect(left.locator("li")).toHaveText([
      "Over 50 MB (1): huge.jpg",
      `${wrong} (1): notes.txt`,
      "The same file chosen twice (1): a.jpg",
    ]);
    const status = page.locator("#widget-status");
    await expect(status).toContainText("3 of 5 files were left out.");
    await expect(status).toContainText("Over 50 MB (1): huge.jpg");

    // Files added later join the list, up to its limit.
    await choose(
      page,
      Array.from({ length: 10 }, (_, i) => ({ name: `b${i}.jpg` })),
      good,
    );
    await expect(rows).toHaveCount(10);
    await expect(left.locator("li")).toHaveText([
      "Over the limit of 10 at a time (2): b8.jpg, b9.jpg",
    ]);

    // One that is there already is no reason to leave the list.
    await choose(page, [{ name: "b1.jpg" }], good);
    await expect(rows).toHaveCount(10);
    await expect(left.locator("p")).toHaveText("1 of 1 files was left out.");

    // Names are text, wherever they are shown.
    await page.locator("#filelist .icon-btn").first().click();
    await choose(
      page,
      [{ name: "c.jpg" }, { name: "<img src=x>.txt", type: "text/plain" }],
      good,
    );
    await expect(left).toContainText("<img src=x>.txt");
    await expect(left.locator("img")).toHaveCount(0);
  });

  test(`${path} shows the error screen when nothing can be used`, async ({
    page,
  }) => {
    const good = await plainJpeg();
    await openTool(page, path);
    await choose(page, [{ name: "huge.jpg", mb: 50 }], good);
    await expect(page.locator("#err-title")).toHaveText("File too large");
    await expect(page.locator("#err-message")).toContainText("huge.jpg");
    await expect(page.locator("#err-left-out")).toBeHidden();
    await page.locator("#try-another-btn").click();

    await choose(
      page,
      [
        { name: "huge.jpg", mb: 50 },
        { name: "notes.txt", type: "text/plain" },
      ],
      good,
    );
    await expect(page.locator("#err-title")).toBeFocused();
    await expect(page.locator("#err-left-out li")).toHaveCount(2);

    // With photos already chosen, carrying on keeps them.
    await page.locator("#try-another-btn").click();
    await choose(page, [{ name: "a.jpg" }], good);
    await choose(page, [{ name: "notes.txt", type: "text/plain" }], good);
    await expect(page.locator("#err-title")).toHaveText("Unsupported file type");
    await expect(page.locator("#err-left-out")).toBeHidden();
    await page.locator("#remove-continue-btn").click();
    await expect(page.locator("#filelist .filerow")).toHaveCount(1);
  });
}

// ---- Long names ------------------------------------------------------------

const LONG = "Holiday photos from the long weekend in the mountains with everyone ";
const nasty = (n: number, ext: string) => `${LONG}<b>${n}</b> IMG_001${n}.${ext}`;

/** The whole name is there, as text, and the number near its end is on screen. */
async function expectShown(name: Locator, full: string) {
  await expect(name).toHaveText(full, { useInnerText: false });
  expect(await name.textContent()).toBe(full);
  await expect(name).toHaveAttribute("title", full);
  await expect(name.locator("b")).toHaveCount(0);
  const { cut, left, right } = await name.evaluate((el) => {
    const box = el.getBoundingClientRect();
    const start = el.querySelector(".name-start")!;
    const text = el.querySelector(".name-end")!.firstChild as Text;
    // "2.jpg" of IMG_0012.jpg, and whatever comes between.
    const range = document.createRange();
    range.setStart(text, /\d(?=\D*$|-)/.exec(text.data)!.index);
    range.setEnd(text, text.length);
    const r = range.getBoundingClientRect();
    return {
      cut: start.scrollWidth > start.clientWidth,
      left: r.left - box.left,
      right: box.right - r.right,
    };
  });
  expect(cut).toBe(true);
  expect(left).toBeGreaterThanOrEqual(0);
  expect(right).toBeGreaterThanOrEqual(-1);
}

test("two long names that differ at the end can be told apart", async ({
  page,
}) => {
  test.slow();
  await page.setViewportSize({ width: 390, height: 844 });
  const jpg = await plainJpeg();
  const names = page.locator(".file-name:visible");

  for (const [path, suffix] of [
    ["/resize-image/", "-600x750"],
    ["/remove-exif/", "-clean"],
  ]) {
    await openTool(page, path);
    await add(page, ...[2, 3].map((n) => file(nasty(n, "jpg"), jpg, "image/jpeg")));
    await expectShown(names.nth(0), nasty(2, "jpg"));
    await expectShown(names.nth(1), nasty(3, "jpg"));
    await page.locator("#convert-btn").click();
    await expect(page.locator("#state-done")).toBeVisible();
    await expectShown(names.nth(1), nasty(3, "jpg").replace(".jpg", `${suffix}.jpg`));
    // The number, not only what the tool put on the end.
    await expect(names.nth(1).locator(".name-end")).toContainText("013");
  }

  await openTool(page, "/tiff-to-jpg/");
  const tiff = await plainTiff();
  await add(page, ...[2, 3].map((n) => file(nasty(n, "tif"), tiff, "image/tiff")));
  await expectShown(names.nth(1), nasty(3, "tif"));
  await el(page, "convert-btn").click();
  await expect(page.locator('[data-panel="done"]')).toBeVisible();
  await expectShown(names.nth(1), nasty(3, "jpg"));

  await openTool(page, "/cr2-to-jpg/");
  const cr2 = makeCr2({ jpeg: jpg, full: [60, 40] });
  await add(page, ...[2, 3].map((n) => file(nasty(n, "CR2"), cr2)));
  await expectShown(names.nth(1), nasty(3, "CR2"));

  await openTool(page, "/flatten-pdf/");
  await add(page, file(nasty(2, "pdf"), await makeTextPdf(1), "application/pdf"));
  await expect(page.locator('[data-panel="options"]')).toBeVisible();
  await expectShown(names, nasty(2, "pdf"));

  await openTool(page, "/gif-compressor/");
  await add(page, file(nasty(2, "gif"), threeColourGif(), "image/gif"));
  await expect(page.locator("#state-ready")).toBeVisible();
  await expectShown(names, nasty(2, "gif"));
});

test("the resize controls fit a small phone", async ({ page }) => {
  await openTool(page, "/resize-image/");
  await add(page, file(nasty(2, "jpg"), await plainJpeg(), "image/jpeg"));
  await page.locator("#preset-select").selectOption("custom");
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    const spill = await page.locator("#state-selected").evaluate((state) => {
      const right = state.getBoundingClientRect().right;
      return [...state.querySelectorAll("select, input, button")]
        .filter((e) => e.getBoundingClientRect().right > right + 1)
        .map((e) => e.id);
    });
    expect(spill, `at ${width}`).toEqual([]);
  }
});

// ---- ZIPs ------------------------------------------------------------------

const eml = makeEml({
  headers: ["From: a@example.com", "Subject: Two files"],
  text: "See attached",
  attachments: [
    { name: "one.txt", type: "text/plain", bytes: new Uint8Array([65]) },
    { name: "two.txt", type: "text/plain", bytes: new Uint8Array([66]) },
  ],
});
async function twoPictures() {
  const pdf = await PdfBuilder.create();
  for (const width of [120, 160])
    pdf.show(pdf.flate(pattern(width, 100), "DeviceRGB"));
  return pdf.save();
}

/** Every other tool that saves a ZIP, up to where the ZIP can be asked for. */
const zips: {
  path: string;
  button: string;
  label: string | RegExp;
  zip: string;
  chunk?: RegExp;
  /** Saves one file on its own, when the tool has such a button. */
  single?: string;
  make(page: Page): Promise<void>;
}[] = [
  ...["/resize-image/", "/remove-exif/"].map((path) => ({
    path,
    button: "download-all-btn",
    label: "Download all (2)",
    zip: path === "/resize-image/" ? "resized-images.zip" : "clean-photos.zip",
    single: "#results-list .filerow button",
    async make(page: Page) {
      const jpg = await plainJpeg();
      await add(page, file("a.jpg", jpg, "image/jpeg"), file("b.jpg", jpg, "image/jpeg"));
      await page.locator("#convert-btn").click();
    },
  })),
  {
    path: "/tiff-to-jpg/",
    button: "download-btn",
    label: "Download all 2 (ZIP)",
    zip: "tiff-to-jpg.zip",
    single: ".tw-save",
    async make(page) {
      const tiff = await plainTiff();
      await add(page, file("a.tif", tiff), file("b.tif", tiff));
      await el(page, "convert-btn").click();
    },
  },
  {
    path: "/cr2-to-jpg/",
    button: "download-btn",
    label: "Download all 2 (ZIP)",
    zip: "cr2-to-jpg.zip",
    chunk: /zipWriter/,
    single: ".cw-save",
    async make(page) {
      const cr2 = makeCr2({ jpeg: await plainJpeg(), full: [60, 40] });
      await add(page, file("a.CR2", cr2), file("b.CR2", cr2));
      await el(page, "convert-btn").click();
    },
  },
  {
    path: "/eml-to-pdf/",
    button: "zip-btn",
    label: "Save all (ZIP)",
    zip: "two-attachments.zip",
    single: 'button[aria-label="Save one.txt"]',
    async make(page) {
      await add(page, file("two.eml", eml));
      await el(page, "open-btn").click();
    },
  },
  {
    path: "/gif-to-frames/",
    button: "download-btn",
    label: "Download 3 frames · ZIP",
    zip: "cat-frames.zip",
    single: "#save-one-btn",
    async make(page) {
      await add(page, file("cat.gif", threeColourGif(), "image/gif"));
      await page.locator("#split-btn").click();
    },
  },
  {
    path: "/extract-images-from-pdf/",
    button: "download-btn",
    label: "Download 2 images · ZIP",
    zip: "report-images.zip",
    single: ".grid .save",
    async make(page) {
      await add(page, file("report.pdf", await twoPictures(), "application/pdf"));
      await el(page, "apply-btn").click();
    },
  },
  {
    path: "/redact-image/",
    button: "download-btn",
    label: "Download all (.zip)",
    zip: "redacted-images.zip",
    async make(page) {
      const png = makeTestPng();
      await add(page, file("a.png", png, "image/png"), file("b.png", png, "image/png"));
      await expect(page.locator('[data-panel="editor"]')).toBeVisible();
      await dragBox(page, el(page, "stage"), SECRET_RECT);
      await el(page, "apply-all-btn").click();
      await el(page, "apply-btn").click();
    },
  },
];

const said = (page: Page) =>
  page.locator('[role="status"]:not([hidden])').filter({ visible: true });

for (const { path, button, label, zip, chunk = /jszip/, single, make } of zips) {
  test(`${path} the ZIP button says it is busy, and can't be pressed twice`, async ({
    page,
  }) => {
    // Hold the packing back, so there is something to look at.
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route(chunk, async (r) => {
      await held;
      await r.continue();
    });
    await openTool(page, path);
    await make(page);
    const all = el(page, button);
    await expect(all).toBeVisible();
    await expect(all).toHaveText(label);

    const got: string[] = [];
    page.on("download", (d) => got.push(d.suggestedFilename()));
    await all.press("Enter");
    await expect(all).toHaveText("Making the ZIP… 0%");
    await expect(all).toHaveAttribute("aria-disabled", "true");
    await expect(all).toBeFocused();
    await expect(said(page).filter({ hasText: "Making the ZIP…" })).toHaveCount(1);
    await all.press("Enter");
    await all.click({ force: true });

    const downloading = page.waitForEvent("download");
    release();
    const bytes = await downloadBytes(await downloading);
    expect(Object.keys((await JSZip.loadAsync(bytes)).files).length).toBeGreaterThan(1);
    await expect(all).toHaveText(label);
    await expect(all).not.toHaveAttribute("aria-disabled");
    await expect(said(page).filter({ hasText: `Download started: ${zip}` })).toHaveCount(1);
    await page.waitForTimeout(200);
    expect(got).toEqual([zip]);
  });

  // Redacted images have no buttons of their own: see redact-image-batch.
  if (single)
    test(`${path} a ZIP tool that didn't download isn't a failed ZIP`, async ({
      page,
    }) => {
      await openTool(page, path);
      await page.route(chunk, (r) => r.abort());
      await make(page);
      const all = el(page, button);
      await all.click();
      await expect(page.locator(".widget:visible")).toContainText(
        /part of this tool didn't download|needs to download some code/,
      );
      await expect(all).toHaveText(label);
      await expect(all).not.toHaveAttribute("aria-disabled");
      const [one] = await Promise.all([
        page.waitForEvent("download"),
        page.locator(single).first().click(),
      ]);
      expect(one.suggestedFilename()).not.toMatch(/\.zip$/);
    });
}

test("leaving the results stops a ZIP that is still being made", async ({
  page,
}) => {
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route(/jszip/, async (r) => {
    await held;
    await r.continue();
  });
  const got: string[] = [];
  page.on("download", (d) => got.push(d.suggestedFilename()));
  const tool = zips.find((z) => z.path === "/redact-image/")!;
  await openTool(page, tool.path);
  await tool.make(page);
  const all = el(page, tool.button);
  await all.click();
  await expect(all).toHaveText("Making the ZIP… 0%");
  await el(page, "keep-editing-btn").click();
  const loaded = page.waitForResponse(/jszip/);
  release();
  await loaded;
  await page.waitForTimeout(500);
  expect(got).toEqual([]);

  // The next batch gets a button that works.
  await el(page, "apply-btn").click();
  await expect(all).toHaveText("Download all (.zip)");
  await expect(all).not.toHaveAttribute("aria-disabled");
  await Promise.all([page.waitForEvent("download"), all.click()]);
});
