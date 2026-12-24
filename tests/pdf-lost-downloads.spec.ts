// The PDF tools when a download is lost after the page has loaded.
//
// pdf.js fetches character maps, symbol fonts, picture decoders and colour
// profiles as a page needs them, and quietly leaves out whatever needed one it
// can't get. /flatten-pdf/ and /extract-images-from-pdf/ save what pdf.js
// draws, so they must not hand over that file. /sign-pdf/ shows people the page
// they are signing, so it must not show part of it. The metadata tools only
// draw a small preview, and their files don't come from pdf.js at all.
//
// /check-pdf-redaction/ has a spec of its own.

import { expect, test, type Browser, type Page } from "@playwright/test";
import JSZip from "jszip";
import sharp from "sharp";
import { extractPageImages } from "./fixtures";
import { createCopy, downloadBytes, dragBox, openTool } from "./helpers";
import { needsEverything } from "./pdf-parts";

const MESSAGE = /^Your file is fine\. The tool needs to download some code/;

const el = (page: Page, name: string) => page.locator(`[data-el="${name}"]`);
const panel = (page: Page, name: string) => page.locator(`[data-panel="${name}"]`);

/** Wait until one of these panels is the one showing, and say which. */
async function reach(page: Page, names: string[]): Promise<string> {
  const any = page.locator(names.map((n) => `[data-panel="${n}"]`).join(", ")).filter({ visible: true });
  await expect(any).toHaveCount(1, { timeout: 60_000 });
  return (await any.getAttribute("data-panel"))!;
}

async function choose(page: Page, bytes: Uint8Array) {
  await el(page, "file-input").setInputFiles({
    name: "file.pdf", mimeType: "application/pdf", buffer: Buffer.from(bytes),
  });
  return reach(page, ["options", "editor", "error"]);
}

async function save(page: Page) {
  const waiting = page.waitForEvent("download");
  await el(page, "download-btn").click();
  return Buffer.from(await downloadBytes(await waiting));
}

/** Nothing cached, so every download really has to happen. */
async function fresh<T>(browser: Browser, baseURL: string, run: (page: Page) => Promise<T>) {
  const context = await browser.newContext({ baseURL });
  try {
    return await run(await context.newPage());
  } finally {
    await context.close();
  }
}

/** Every pdf.js file a run downloads, apart from its stand-ins for ordinary fonts. */
function pdfjsFiles(page: Page) {
  const paths = new Set<string>();
  page.on("request", (r) => {
    const { pathname } = new URL(r.url());
    if (pathname.startsWith("/pdfjs/") && !/\/Liberation/.test(pathname)) paths.add(pathname);
  });
  return paths;
}

/** The pictures in a flattened file, one a page. */
async function pageImages(bytes: Uint8Array) {
  const { PDFDocument, PDFName, PDFRawStream } = await import("pdf-lib");
  const doc = await PDFDocument.load(bytes);
  return doc.context
    .enumerateIndirectObjects()
    .map(([, o]) => o)
    .filter((o) => o instanceof PDFRawStream)
    .filter((o) => o.dict.get(PDFName.of("Subtype")) === PDFName.of("Image"))
    .map((o) => Buffer.from(o.contents));
}

const pixels = (file: Buffer) => sharp(file).removeAlpha().raw().toBuffer({ resolveWithObject: true });

/** The share of a rectangle, in PDF points on an A4 page, that isn't white. */
async function ink(file: Buffer, [x, y, w, h]: number[]) {
  const { data, info } = await pixels(file);
  const [sx, sy] = [info.width / 595, info.height / 842];
  let [dark, all] = [0, 0];
  for (let j = Math.round((842 - y - h) * sy); j < (842 - y) * sy; j++)
    for (let i = Math.round(x * sx); i < (x + w) * sx; i++) {
      const at = (j * info.width + i) * 3;
      if (Math.min(data[at], data[at + 1], data[at + 2]) < 160) dark++;
      all++;
    }
  return dark / all;
}

/** Where needsEverything() puts each thing. */
const PARTS: Record<string, number[]> = {
  heading: [60, 775, 130, 20],
  japanese: [60, 736, 190, 16],
  symbols: [60, 696, 70, 22],
  dingbats: [260, 696, 60, 22],
  fax: [70, 515, 110, 90],
  "printing colours": [65, 305, 190, 90],
  "jpeg 2000": [335, 305, 180, 118],
  bar: [65, 205, 190, 30],
};

async function flatten(page: Page) {
  await el(page, "apply-btn").click();
  return reach(page, ["done", "options"]);
}

/** Back where they were, with the reason, a way to reload, and no file. */
async function expectKept(page: Page) {
  await expect(panel(page, "done")).toBeHidden();
  await expect(panel(page, "options")).toBeVisible();
  await expect(el(page, "file-name")).toHaveText("file.pdf");
  await expect(el(page, "options-note")).toHaveText(MESSAGE);
  await expect(page.locator("[data-reload]:visible")).toHaveCount(1);
}

test("with nothing lost, everything on the page is in the flattened file", async ({ page }) => {
  await openTool(page, "/flatten-pdf/");
  await choose(page, await needsEverything());
  expect(await flatten(page)).toBe("done");
  const [sheet] = await pageImages(await save(page));
  for (const [name, at] of Object.entries(PARTS)) expect.soft(await ink(sheet, at), name).toBeGreaterThan(0.04);
});

// Safari's engine can't run pdf.js's JPEG 2000 decoder and needs the one in plain
// JavaScript. That was once left off the site, and the picture was simply
// missing there with every download working.
for (const tool of ["sign-pdf", "redact-pdf"]) {
  test(`with nothing lost, everything on the page is on the screen: ${tool}`, async ({ page }) => {
    await openTool(page, `/${tool}/`);
    expect(await choose(page, await needsEverything())).toBe("editor");
    const png = await el(page, "stage").evaluate((c: HTMLCanvasElement) => c.toDataURL("image/png").split(",")[1]);
    const shown = Buffer.from(png, "base64");
    for (const [name, at] of Object.entries(PARTS)) expect.soft(await ink(shown, at), name).toBeGreaterThan(0.04);
    if (tool === "sign-pdf") return;

    await dragBox(page, el(page, "stage"), { x: 0.1, y: 0.88, w: 0.3, h: 0.05 });
    await createCopy(page);
    await reach(page, ["done"]);
    const [sheet] = await extractPageImages(await save(page));
    for (const [name, at] of Object.entries(PARTS))
      expect.soft(await ink(Buffer.from(sheet), at), `${name}, in the copy`).toBeGreaterThan(0.04);
  });
}

test("only a browser that needs the plain JavaScript decoder downloads it", async ({ page, browserName }) => {
  await openTool(page, "/flatten-pdf/");
  const seen = pdfjsFiles(page);
  await choose(page, await needsEverything());
  await flatten(page);
  expect([...seen].some((p) => p.endsWith("/openjpeg.wasm"))).toBe(true);
  const copies = [...seen].filter((p) => p.includes("nowasm")).map((p) => p.split("/").pop());
  expect(copies).toEqual(browserName === "webkit" ? ["openjpeg_nowasm_fallback.js"] : []);

  // Served as anything else, a browser won't import it.
  const base = [...seen].find((p) => p.endsWith("/openjpeg.wasm"))!.replace("openjpeg.wasm", "");
  for (const name of ["openjpeg", "jbig2"]) {
    const response = await page.request.get(`${base}${name}_nowasm_fallback.js`);
    expect(response.status()).toBe(200);
    expect(response.headers()["content-type"]).toMatch(/javascript/);
  }
});

test("with nothing lost, every picture comes out of the file", async ({ page }) => {
  await openTool(page, "/extract-images-from-pdf/");
  await choose(page, await needsEverything());
  await el(page, "apply-btn").click();
  await reach(page, ["done"]);
  await expect(el(page, "img-notes")).toBeEmpty();
  await el(page, "img-all").click();
  const zip = await JSZip.loadAsync(await save(page));
  const sizes: Record<string, number[]> = {};
  for (const f of Object.values(zip.files)) {
    const { data, info } = await pixels(await f.async("nodebuffer"));
    sizes[`${info.width}x${info.height}`] = [...data.subarray(0, 3)];
  }
  expect(Object.keys(sizes).sort()).toEqual(["400x120", "40x20", "48x32"]);
  const [r, g, b] = sizes["48x32"];
  expect([r > 140, g < 90, b < 90], `jpeg 2000: ${[r, g, b]}`).toEqual([true, true, true]);
});

for (const tool of ["flatten-pdf", "extract-images-from-pdf"]) {
  test(`${tool} offers no file with something missing`, async ({ browser, baseURL }) => {
    test.setTimeout(240_000);
    const bytes = await needsEverything();
    const paths = await fresh(browser, baseURL!, async (page) => {
      await openTool(page, `/${tool}/`);
      const opening = pdfjsFiles(page);
      await choose(page, bytes);
      // Extracting works on a copy with only the pictures in it, so what the
      // preview needed says nothing about the files that come out.
      const applying = tool === "flatten-pdf" ? opening : pdfjsFiles(page);
      await el(page, "apply-btn").click();
      await reach(page, ["done"]);
      return [...applying];
    });
    const needed = [/\/jbig2\.wasm$/, /\/openjpeg\.wasm$/, /\/qcms_bg\.wasm$/, /\/iccs\//];
    if (tool === "flatten-pdf") needed.push(/\/cmaps\//, /\/FoxitSymbol\.pfb$/, /\/FoxitDingbats\.pfb$/);
    for (const part of needed) expect(paths.some((p) => part.test(p)), String(part)).toBe(true);

    const outcome: Record<string, string> = {};
    for (const path of paths) {
      await fresh(browser, baseURL!, async (page) => {
        await openTool(page, `/${tool}/`);
        await page.context().route(`**${path}`, (r) => r.abort());
        let at = await choose(page, bytes);
        if (at === "options") {
          await el(page, "apply-btn").click();
          at = await reach(page, ["done", "options", "error"]);
        }
        outcome[path] = at === "done" ? "gave a file" : "no file";
        if (at === "options") await expectKept(page);
        if (at === "error") await expect(el(page, "err-message")).toHaveText(MESSAGE);
      });
    }
    expect(outcome).toEqual(Object.fromEntries(paths.map((p) => [p, "no file"])));
  });
}

test("flattening again works once the connection is back, with the file and settings kept", async ({ page }) => {
  await openTool(page, "/flatten-pdf/");
  await page.context().route("**/cmaps/**", (r) => r.abort());
  await choose(page, await needsEverything());
  await el(page, "quality").selectOption("high");
  expect(await flatten(page)).toBe("options");
  await expectKept(page);
  await expect(el(page, "quality")).toHaveValue("high");

  await page.context().unroute("**/cmaps/**");
  expect(await flatten(page)).toBe("done");
  const [sheet] = await pageImages(await save(page));
  for (const [name, at] of Object.entries(PARTS)) expect.soft(await ink(sheet, at), name).toBeGreaterThan(0.04);
});

test("a failed flatten lets go of its pages, and failing to open the file again changes nothing", async ({ page }) => {
  await page.addInitScript(() => {
    const made: HTMLCanvasElement[] = [];
    Object.assign(window, { made });
    const real = document.createElement;
    document.createElement = function (this: Document, ...args: [string]) {
      const node = real.apply(this, args);
      if (node instanceof HTMLCanvasElement) made.push(node);
      return node;
    } as never;
  });
  const held = () =>
    page.evaluate(() => (window as unknown as { made: HTMLCanvasElement[] }).made.filter((c) => c.width * c.height > 1e6).length);
  await openTool(page, "/flatten-pdf/");
  await page.context().route("**/cmaps/**", (r) => r.abort());
  await choose(page, await needsEverything());
  await el(page, "quality").selectOption("high");
  const workers = page.workers().length;
  expect(workers).toBeGreaterThan(0);

  // The first try opens the file again, and loses the same thing drawing it.
  expect(await flatten(page)).toBe("options");
  await expectKept(page);
  expect(await held()).toBe(0);
  await expect.poll(() => page.workers().length).toBe(workers);

  // Now it can't even be opened again.
  await page.evaluate(() => {
    const Real = window.Worker;
    Object.assign(window, { gone: 0 });
    window.Worker = class extends Real {
      constructor(_: string | URL, options?: WorkerOptions) {
        super(new URL("/gone.js", location.href), options);
        (window as unknown as { gone: number }).gone++;
      }
    };
  });
  for (let i = 0; i < 2; i++) {
    expect(await flatten(page)).toBe("options");
    await expectKept(page);
    await expect(el(page, "quality")).toHaveValue("high");
    await expect.poll(() => page.workers().length).toBe(workers);
  }
  expect(await page.evaluate(() => (window as unknown as { gone: number }).gone)).toBe(2);
});

test("nobody is asked to sign a page with something missing", async ({ browser, baseURL }) => {
  test.setTimeout(240_000);
  const bytes = await needsEverything();
  const paths = await fresh(browser, baseURL!, async (page) => {
    await openTool(page, "/sign-pdf/");
    const seen = pdfjsFiles(page);
    expect(await choose(page, bytes)).toBe("editor");
    return [...seen];
  });
  // Without the colour files the colours are slightly off and nothing is gone,
  // and they never reach the signed file.
  const colour = /\/qcms_bg\.wasm$|\/iccs\//;
  const outcome: Record<string, string> = {};
  for (const path of paths) {
    await fresh(browser, baseURL!, async (page) => {
      await openTool(page, "/sign-pdf/");
      await page.context().route(`**${path}`, (r) => r.abort());
      outcome[path] = await choose(page, bytes);
      if (outcome[path] !== "error") return;
      await expect(el(page, "err-message")).toHaveText(MESSAGE);
      await expect(page.locator("[data-reload]:visible")).toHaveCount(1);
    });
  }
  expect(outcome).toEqual(Object.fromEntries(paths.map((p) => [p, colour.test(p) ? "editor" : "error"])));
});

test("a decoder this browser can't run, and no replacement for it, counts as lost", async ({ page }) => {
  await openTool(page, "/flatten-pdf/");
  await page.context().route("**/openjpeg.wasm", (r) =>
    r.fulfill({ contentType: "application/wasm", body: Buffer.from("not a decoder") }),
  );
  await page.context().route("**/openjpeg_nowasm_fallback.js", (r) => r.abort());
  await choose(page, await needsEverything());
  expect(await flatten(page)).toBe("options");
  await expectKept(page);
});
