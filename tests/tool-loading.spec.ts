// What a tool says when part of its own code can't be downloaded, and what
// happens to a file that arrives before the tool is ready. Every tool fetches
// its heavy code on first use, so a dropped connection used to look the same as
// a damaged file.

import { expect, test, type Page } from "@playwright/test";
import { earlyStrings } from "../src/lib/converterStrings";
import { makeCr2 } from "./canon-raw-fixtures";
import { makeEml } from "./email-fixtures";
import { makeTextPdf } from "./fixtures";
import { threeColourGif } from "./gif-fixtures";
import { openTool } from "./helpers";
import { FULL, clearWebp, exifBlock, jpeg, plainJpeg, plainTiff } from "./photo-fixtures";
import { makeRar } from "./rar-fixtures";

const TITLE = "Part of this tool didn't load";
const ADVICE = /Your file is fine\..*Check your connection/;

type Made = { name: string; mimeType: string; buffer: Buffer };
const file = (name: string, bytes: Uint8Array, mimeType = ""): Made => ({
  name,
  mimeType,
  buffer: Buffer.from(bytes),
});
const pdf = async () => file("report.pdf", await makeTextPdf(1), "application/pdf");
const gif = async () => file("cat.gif", threeColourGif(), "image/gif");
const jpg = async () => file("photo.jpg", await plainJpeg(), "image/jpeg");
const webp = async () => file("photo.webp", await clearWebp(), "image/webp");
const svg = async () =>
  file(
    "dot.svg",
    Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><rect width="20" height="20"/></svg>'),
    "image/svg+xml",
  );
const eml = async () => file("note.eml", makeEml({ text: "Hello there", headers: [] } as never));

const input = (page: Page) => page.locator('[data-el="file-input"], #file-input').first();
const errTitle = (page: Page) => page.locator('[data-el="err-title"], #err-title').first();
const errMessage = (page: Page) => page.locator('[data-el="err-message"], [data-el="err-list"], #err-message').first();

/**
 * Lose the connection. Not setOffline(): in Playwright's WebKit that also stops
 * the page reading a File it already has, which being offline doesn't do.
 */
const cutOff = (page: Page) => page.context().route(/^https?:/, (r) => r.abort());

/** The panel each tool reaches once its heavy code has run. */
const WORKED = [
  ...["editor", "options", "view", "done"].map((p) => `[data-panel="${p}"]`),
  ...["#state-ready", "#state-work"],
].join(", ");

/** Every tool that downloads something between choosing a file and the result. */
const tools: { path: string; make: () => Promise<Made>; press?: string; worked?: string }[] = [
  { path: "/sign-pdf/", make: pdf },
  { path: "/flatten-pdf/", make: pdf },
  { path: "/remove-metadata-from-pdf/", make: pdf },
  { path: "/pdf-metadata-viewer/", make: pdf },
  { path: "/extract-images-from-pdf/", make: pdf },
  { path: "/eml-to-pdf/", make: eml, press: '[data-el="open-btn"]' },
  { path: "/tiff-to-jpg/", make: async () => file("scan.tif", await plainTiff(), "image/tiff"), worked: '[data-panel="selected"]' },
  {
    path: "/cr2-to-jpg/",
    make: async () => file("IMG_0001.CR2", makeCr2({ jpeg: await plainJpeg(), full: [60, 40] })),
    worked: '[data-panel="selected"]',
  },
  {
    path: "/rar-to-zip/",
    make: async () => file("a.rar", makeRar([{ name: "a.txt", data: new Uint8Array([65]) }])),
    press: '[data-el="convert-btn"]',
  },
  {
    path: "/exif-viewer/",
    make: async () => file("photo.jpg", await jpeg({ exif: exifBlock(FULL) }), "image/jpeg"),
    press: '[data-el="show-btn"]',
  },
  { path: "/gif-compressor/", make: gif },
  { path: "/gif-speed-changer/", make: gif },
  { path: "/gif-to-frames/", make: gif },
];

for (const { path, make, press, worked = WORKED } of tools) {
  test(`${path} offline: a failed download isn't blamed on the file`, async ({ page }) => {
    await openTool(page, path);
    await cutOff(page);
    await input(page).setInputFiles(await make());
    if (press) await page.locator(press).click();
    await expect(errTitle(page)).toHaveText(TITLE);
    await expect(errMessage(page)).toHaveText(ADVICE);
    await expect(page.locator("[data-reload]:visible")).toHaveCount(1);
  });

  // Browsers remember a failed import(), and WebKit can go on failing after a
  // plain reload. The button has to get past both.
  test(`${path} works again after its reload button is pressed`, async ({ page }) => {
    const made = await make();
    await openTool(page, path);
    await cutOff(page);
    await input(page).setInputFiles(made);
    if (press) await page.locator(press).click();
    const reload = page.locator("[data-reload]:visible");
    await expect(reload).toHaveText("Reload the page");

    // Still offline: say so, and don't lose the page to a browser error.
    await reload.click();
    await expect(reload).toHaveText(/Still not connected/);
    await expect(errTitle(page)).toBeVisible();

    await page.context().unroute(/^https?:/);
    await Promise.all([page.waitForEvent("load"), reload.click()]);
    await page.locator('[data-ready="true"]').first().waitFor({ state: "attached" });
    await input(page).setInputFiles(made);
    if (press) await page.locator(press).click();
    await expect(page.locator(worked).filter({ visible: true })).toHaveCount(1);
    await expect(errTitle(page)).toBeHidden();
  });
}

test("GIF to MP4 offline: a failed download isn't blamed on the file", async ({ page }) => {
  await openTool(page, "/gif-to-mp4/");
  test.skip(await page.locator("#state-unsupported").isVisible(), "no H.264 encoder here");
  await cutOff(page);
  await input(page).setInputFiles(await gif());
  await expect(errTitle(page)).toHaveText(TITLE);
  await expect(errMessage(page)).toHaveText(ADVICE);
});

test("the pdf.js worker alone failing is reported the same way", async ({ page }) => {
  await page.route(/pdf\.worker/, (r) => r.abort());
  for (const path of ["/sign-pdf/", "/flatten-pdf/", "/remove-metadata-from-pdf/", "/pdf-metadata-viewer/", "/extract-images-from-pdf/"]) {
    await openTool(page, path);
    await input(page).setInputFiles(await pdf());
    await expect(errTitle(page)).toHaveText(TITLE);
  }
});

test("signing has everything it needs before anything is placed", async ({ page }) => {
  await openTool(page, "/sign-pdf/");
  await input(page).setInputFiles(await pdf());
  await expect(page.locator('[data-panel="editor"]')).toBeVisible();
  await cutOff(page);
  await page.locator('[data-el="text-input"]').fill("Agreed");
  await page.locator('[data-el="add-text-btn"]').click();
  await expect(page.locator("[data-sign-item]")).toHaveCount(1);

  // The handwriting fonts are the one part that still comes later.
  await page.locator('[data-el="create-btn"]').click();
  await expect(page.locator('[data-el="sig-dialog"]')).toBeVisible();
  await page.locator('input[name="sg-method"][value="type"]').check({ force: true });
  await expect(page.locator('[data-el="sig-dialog"]')).toContainText("The handwriting styles didn't load");
  await page.locator('[data-el="sig-close"]').click();

  await page.locator('[data-el="apply-btn"]').click();
  await expect(page.locator('[data-panel="done"]')).toBeVisible();
});

test("signing: a missing part is found when the PDF is opened", async ({ page }) => {
  await openTool(page, "/sign-pdf/");
  await page.route(/signature\.[^/]*\.js/, (r) => r.abort());
  await input(page).setInputFiles(await pdf());
  await expect(errTitle(page)).toHaveText(TITLE);
});

test("a damaged PDF is still called damaged", async ({ page }) => {
  for (const path of ["/sign-pdf/", "/flatten-pdf/", "/pdf-metadata-viewer/"]) {
    await openTool(page, path);
    await input(page).setInputFiles(file("bad.pdf", Buffer.from("not a pdf at all"), "application/pdf"));
    await expect(errTitle(page)).toHaveText("We couldn't open that PDF");
    await expect(errTitle(page)).toBeFocused();
  }
});

test("a crash isn't reported as a lost download", async ({ page }) => {
  // A worker that runs and then throws, which is how a real crash arrives.
  await page.route(/rar\.worker/, (r) =>
    r.fulfill({ contentType: "text/javascript", body: "onmessage = () => { throw new Error('x'); };" }),
  );
  await openTool(page, "/rar-to-zip/");
  await input(page).setInputFiles(file("a.rar", Buffer.from("x")));
  await page.locator('[data-el="convert-btn"]').click();
  await expect(errTitle(page)).toHaveText("We couldn't convert that file");
  await expect(errMessage(page)).toContainText("ran out of memory");
});

/** Drop a file the way a person does, without waiting for the tool. */
async function dropEarly(page: Page, made: Made) {
  return page.evaluate(
    ({ name, type, b64 }) => {
      const raw = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const data = new DataTransfer();
      data.items.add(new File([raw], name, { type }));
      const drop = new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: data });
      document.querySelector(".dropzone")!.dispatchEvent(drop);
      return drop.defaultPrevented;
    },
    { name: made.name, type: made.mimeType, b64: made.buffer.toString("base64") },
  );
}

for (const [path, make, shown] of [
  ["/sign-pdf/", pdf, '[data-panel="editor"]'],
  ["/flatten-pdf/", pdf, '[data-panel="options"]'],
  ["/eml-to-pdf/", eml, '[data-panel="selected"]'],
  ["/gif-compressor/", gif, "#state-ready"],
  ["/remove-exif/", jpg, "#state-selected"],
  ["/resize-image/", jpg, "#state-selected"],
  ["/webp-to-png/", webp, "#state-selected"],
  ["/svg-to-png/", svg, "#state-selected"],
  ["/webp-a-png/", webp, "#state-selected"],
] as const) {
  const s = earlyStrings[path === "/webp-a-png/" ? "es" : "en"];
  test(`${path} keeps a file dropped before the tool has loaded`, async ({ page }) => {
    let open = () => {};
    const gate = new Promise<void>((resolve) => (open = resolve));
    await page.route(/\/_astro\/.*\.js/, async (r) => {
      await gate;
      await r.continue();
    });
    await page.goto(path, { waitUntil: "commit" });
    await page.locator(".dropzone").waitFor();
    await expect(page.locator('[data-ready="true"]')).toHaveCount(0);

    // Not cancelling the drop makes the browser leave the page for the file.
    expect(await dropEarly(page, await make())).toBe(true);
    const title = page.locator(".dz-title");
    const idle = path === "/webp-a-png/" ? /^Arrastra/ : /^Drag & drop/;
    await expect(title).toHaveText(s.gettingReady);
    open();
    await expect(page.locator(shown)).toBeVisible();
    await expect(title).toHaveText(idle);
  });

  test(`${path} says so when the tool itself doesn't load`, async ({ page }) => {
    await page.route(/\/_astro\/.*\.js/, (r) => r.abort());
    await page.goto(path);
    const notice = page.locator('[data-early="failed"]');
    await expect(notice).toBeVisible();
    await expect(notice).toContainText(s.notLoadedTitle);
    await expect(notice).toContainText(s.notLoaded);
    await expect(page.locator(".dropzone button")).toBeHidden();

    const reload = notice.getByRole("button", { name: s.reload });
    await page.route(/^https?:/, (r) => r.abort());
    await reload.click();
    await expect(notice.getByRole("button")).toHaveText(s.notConnected);
    // The longest thing the button says still fits a small phone.
    await page.setViewportSize({ width: 320, height: 640 });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(320);

    await page.unrouteAll();
    await notice.getByRole("button").click();
    await page.locator('[data-ready="true"]').first().waitFor({ state: "attached" });
    await input(page).setInputFiles(await make());
    await expect(page.locator(shown)).toBeVisible();
  });
}

test("a ZIP that can't be made offline says why, and offers the reload", async ({ page }) => {
  await openTool(page, "/gif-to-frames/");
  await input(page).setInputFiles(await gif());
  await page.locator("#split-btn").click();
  await expect(page.locator(".cell")).toHaveCount(3);
  await cutOff(page);
  await page.locator("#download-btn").click();
  const note = page.locator("#save-error");
  await expect(note).toHaveText(ADVICE);
  await expect(note).toContainText("You can still save frames one at a time");
  await expect(note.locator("[data-reload]")).toBeVisible();
  // True, too: one frame needs nothing more.
  await page.locator("#none-btn").click();
  await page.locator(".cell .tick").first().click();
  const [saved] = await Promise.all([page.waitForEvent("download"), page.locator("#download-btn").click()]);
  expect(saved.suggestedFilename()).toMatch(/\.png$/);
});
