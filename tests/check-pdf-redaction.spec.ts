// /check-pdf-redaction/ says which pages still have something under a box.
//
// A checker can be wrong in two directions, and both matter: missing a leak
// tells someone an unsafe file is fine, and crying wolf on a good redaction
// teaches them to ignore it. So every way of hiding something here has a
// matching file where the same thing was really removed, and real documents
// with no redaction at all have to come back clear.
//
// The third claim is a promise: the hidden text never reaches the page.

import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import type { PDFDocument as Doc, PDFPage } from "pdf-lib";
import {
  encryptWithQpdf,
  extractText,
  makeChromeStatementPdf,
  makeFindPdf,
  makeFormPdf,
  makeLeakyPdf,
  makeOcrScanPdf,
  makeTextPdf,
} from "./fixtures";
import { downloadBytes, dragBox, openTool, watchOrigins } from "./helpers";

const PATH = "/check-pdf-redaction/";
const SECRET = "QUILLFEATHER";

// ---- Files ----

async function build(
  draw: (doc: Doc, page: PDFPage, lib: typeof import("pdf-lib")) => unknown,
): Promise<Uint8Array> {
  const lib = await import("pdf-lib");
  const doc = await lib.PDFDocument.create();
  const page = doc.addPage([595, 842]);
  page.drawText("Northwind Bank, account summary", { x: 60, y: 760, size: 20 });
  await draw(doc, page, lib);
  return doc.save();
}

const bar = (
  page: PDFPage,
  lib: typeof import("pdf-lib"),
  x: number,
  y: number,
  width: number,
  height: number,
  colour: [number, number, number] = [0, 0, 0],
) => page.drawRectangle({ x, y, width, height, color: lib.rgb(...colour) });

/** One line with the name in the middle, drawn as a single run. */
const lineWithName = (covered: [number, number, number] | null) =>
  build(async (doc, page, lib) => {
    const font = await doc.embedFont(lib.StandardFonts.Helvetica);
    const size = 12;
    const before = "This statement was sent to ";
    const after = " on the first of March.";
    page.drawText(before + SECRET + after, { x: 60, y: 700, size, font });
    const x = 60 + font.widthOfTextAtSize(before, size);
    const w = font.widthOfTextAtSize(SECRET, size);
    if (covered) bar(page, lib, x - 1, 697, w + 2, 13, covered);
  });

/** The same line with the name taken out, and the bar where it was. */
const lineWithoutName = () =>
  build(async (doc, page, lib) => {
    const font = await doc.embedFont(lib.StandardFonts.Helvetica);
    const size = 12;
    const before = "This statement was sent to ";
    const x = 60 + font.widthOfTextAtSize(before, size);
    const w = font.widthOfTextAtSize(SECRET, size);
    page.drawText(before, { x: 60, y: 700, size, font });
    page.drawText(" on the first of March.", { x: x + w, y: 700, size, font });
    bar(page, lib, x - 1, 697, w + 2, 13);
  });

/** A picture of writing, with or without a bar burned into its pixels. */
async function scanPng(page: Page, burned: boolean): Promise<Buffer> {
  const url = await page.evaluate((burned) => {
    const c = document.createElement("canvas");
    c.width = 900;
    c.height = 300;
    const g = c.getContext("2d")!;
    g.fillStyle = "#f4f1ea";
    g.fillRect(0, 0, 900, 300);
    g.fillStyle = "#222";
    g.font = "60px sans-serif";
    g.fillText("Account holder", 30, 90);
    g.fillText("Margaret Holloway", 30, 210);
    if (burned) {
      g.fillStyle = "#000";
      g.fillRect(20, 140, 560, 100);
    }
    return c.toDataURL("image/png");
  }, burned);
  return Buffer.from(url.split(",")[1], "base64");
}

const scanPdf = (png: Buffer, boxed: boolean) =>
  build(async (doc, page, lib) => {
    const img = await doc.embedPng(png);
    page.drawImage(img, { x: 60, y: 500, width: 450, height: 150 });
    if (boxed) bar(page, lib, 70, 530, 280, 50);
  });

/** Add an annotation pdf-lib has no helper for. */
function annotate(doc: Doc, page: PDFPage, dict: Record<string, unknown>) {
  page.node.addAnnot(
    doc.context.register(
      doc.context.obj({ Type: "Annot", F: 4, ...dict } as never),
    ),
  );
}

// ---- Driving the tool ----

async function runCheck(page: Page, bytes: Uint8Array, name = "file.pdf") {
  await page.locator('[data-el="file-input"]').setInputFiles({
    name,
    mimeType: "application/pdf",
    buffer: Buffer.from(bytes),
  });
  await expect(page.locator('[data-panel="options"]')).toBeVisible();
  await expect(page.locator('[data-el="file-name"]')).toHaveText(name);
  await page.locator('[data-el="apply-btn"]').click();
  await expect(page.locator('[data-panel="done"]')).toBeVisible({
    timeout: 60_000,
  });
}

const verdict = (page: Page) => page.locator('[data-el="report"]');
const kinds = (page: Page) =>
  page
    .locator('[data-el="cr-pages"] p')
    .evaluateAll((ps) => ps.map((p) => (p as HTMLElement).dataset.kind));

async function expectKinds(page: Page, v: string, ks: string[]) {
  await expect(page.locator('[data-panel="done"]')).toBeVisible();
  expect(await kinds(page)).toEqual(ks);
  await expect(verdict(page)).toHaveAttribute("data-verdict", v);
}

// ---- Finds it ----

for (const [name, colour] of [
  ["black", [0, 0, 0]],
  ["navy", [0.08, 0.12, 0.35]],
  ["grey", [0.6, 0.6, 0.6]],
] as const) {
  test(`finds text under a ${name} box in the middle of a line`, async ({
    page,
  }) => {
    const bytes = await lineWithName([...colour]);
    expect((await extractText(bytes)).join(" ")).toContain(SECRET);
    await openTool(page, PATH);
    await runCheck(page, bytes);
    await expectKinds(page, "leak", ["text"]);
    await expect(page.locator('[data-el="fix-link"]')).toBeVisible();
    // Where, never what.
    expect(await page.content()).not.toContain(SECRET);
  });
}

test("finds text under a box added as a comment", async ({ page }) => {
  const bytes = await build((doc, p, lib) => {
    p.drawText(SECRET, { x: 60, y: 700, size: 12 });
    const ap = doc.context.register(
      doc.context.stream("0 0 0 rg 0 0 110 16 re f", {
        Type: "XObject",
        Subtype: "Form",
        BBox: [0, 0, 110, 16],
      }),
    );
    void lib;
    annotate(doc, p, {
      Subtype: "Square",
      Rect: [58, 696, 168, 712],
      IC: [0, 0, 0],
      AP: { N: ap },
    });
  });
  await openTool(page, PATH);
  await runCheck(page, bytes);
  await expectKinds(page, "leak", ["text"]);
});

test("finds text under a box on a rotated page", async ({ page }) => {
  const bytes = await build((_d, p, lib) => {
    p.drawText(SECRET, { x: 60, y: 600, size: 12 });
    bar(p, lib, 56, 596, 120, 15);
    p.setRotation(lib.degrees(90));
  });
  await openTool(page, PATH);
  await runCheck(page, bytes);
  await expectKinds(page, "leak", ["text"]);
});

test("finds the text layer left on a scan whose picture was redacted", async ({
  page,
}) => {
  await openTool(page, PATH);
  const png = await scanPng(page, true);
  const bytes = await build(async (doc, p, lib) => {
    const img = await doc.embedPng(png);
    p.drawImage(img, { x: 60, y: 500, width: 450, height: 150 });
    const font = await doc.embedFont(lib.StandardFonts.Helvetica);
    const key = p.node.newFontDictionary("F0", font.ref);
    p.pushOperators(
      lib.beginText(),
      lib.setTextRenderingMode(lib.TextRenderingMode.Invisible),
      lib.setFontAndSize(key, 28),
      lib.moveText(76, 546),
      lib.showText(font.encodeText(SECRET)),
      lib.endText(),
    );
  });
  await runCheck(page, bytes);
  await expectKinds(page, "leak", ["text"]);
});

test("finds a scan that carries on under a box", async ({ page }) => {
  await openTool(page, PATH);
  await runCheck(page, await scanPdf(await scanPng(page, false), true));
  await expectKinds(page, "leak", ["image"]);
});

test("finds a filled form field under a box", async ({ page }) => {
  const bytes = await build((doc, p) => {
    const f = doc.getForm().createTextField("account");
    f.setText(SECRET);
    f.addToPage(p, { x: 60, y: 690, width: 200, height: 22 });
    const ap = doc.context.register(
      doc.context.stream("0 0 0 rg 0 0 210 30 re f", {
        Type: "XObject",
        Subtype: "Form",
        BBox: [0, 0, 210, 30],
      }),
    );
    annotate(doc, p, {
      Subtype: "Square",
      Rect: [55, 686, 265, 716],
      AP: { N: ap },
    });
  });
  await openTool(page, PATH);
  await runCheck(page, bytes);
  await expectKinds(page, "leak", ["field"]);
  expect(await page.content()).not.toContain(SECRET);
});

test("finds a redaction that was marked but never applied", async ({
  page,
}) => {
  const bytes = await build((doc, p) => {
    p.drawText(SECRET, { x: 60, y: 700, size: 12 });
    annotate(doc, p, { Subtype: "Redact", Rect: [58, 696, 168, 712] });
  });
  await openTool(page, PATH);
  await runCheck(page, bytes);
  await expectKinds(page, "leak", ["unapplied"]);
});

test("reports whited-out text as something to look at", async ({ page }) => {
  await openTool(page, PATH);
  await runCheck(page, await lineWithName([1, 1, 1]));
  await expectKinds(page, "look", ["unseen"]);
  await expect(page.locator('[data-el="fix-link"]')).toBeHidden();
});

test("names the right pages in a longer file", async ({ page }) => {
  const lib = await import("pdf-lib");
  const doc = await lib.PDFDocument.create();
  for (let n = 1; n <= 5; n++) {
    const p = doc.addPage([595, 842]);
    p.drawText(`Page ${n} of the report`, { x: 60, y: 760, size: 14 });
    p.drawText(SECRET, { x: 60, y: 700, size: 12 });
    if (n === 2 || n === 5) bar(p, lib, 56, 696, 120, 15);
  }
  await openTool(page, PATH);
  await runCheck(page, await doc.save());
  await expect(page.locator('[data-el="cr-sub"]')).toContainText(
    "pages 2 and 5",
  );
  await expect(page.locator('[data-el="cr-pages"] img')).toHaveCount(2);
});

// ---- Doesn't cry wolf ----

test("a name that was really removed comes back clear", async ({ page }) => {
  await openTool(page, PATH);
  await runCheck(page, await lineWithoutName());
  await expectKinds(page, "clear", []);
});

test("a bar burned into a scan comes back clear", async ({ page }) => {
  await openTool(page, PATH);
  await runCheck(page, await scanPdf(await scanPng(page, true), false));
  await expectKinds(page, "clear", []);
});

test("ordinary documents come back clear", async ({ page }) => {
  const files: [string, Uint8Array][] = [
    ["text", await makeTextPdf(2)],
    ["find", await makeFindPdf()],
    ["chrome", await makeChromeStatementPdf("Georgia, serif")],
    ["form", await makeFormPdf()],
    ["leaky", await makeLeakyPdf()],
    ["ocr", await makeOcrScanPdf()],
    ["pages", readFileSync("tests/real-exports/pages-statement.pdf")],
    ["word", readFileSync("tests/real-exports/word-web-statement.pdf")],
    [
      "layout",
      await build((_d, p, lib) => {
        // Leaders, rules, white-on-dark headings and blocks used as bars.
        p.drawText("Chapter one ............................ 12", {
          x: 60,
          y: 700,
          size: 11,
        });
        p.drawText("Signed ______________________ Date", {
          x: 60,
          y: 670,
          size: 11,
        });
        bar(p, lib, 50, 620, 400, 26, [0, 0, 0]);
        p.drawText("WHITE HEADING ON BLACK", {
          x: 60,
          y: 628,
          size: 13,
          color: lib.rgb(1, 1, 1),
        });
      }),
    ],
    [
      "strokes",
      await build(async (doc, p, lib) => {
        // Small letters that are one solid stroke, each a run of its own.
        const font = await doc.embedFont(lib.StandardFonts.HelveticaBold);
        [3, 3.5, 4, 4.3, 5, 6, 8, 12, 40].forEach((size, i) =>
          ["I", "l", "1", "i"].forEach((c, j) =>
            p.drawText(c, {
              x: 60.3 + j * 60.2,
              y: 700 - i * 50.3,
              size,
              font,
            }),
          ),
        );
      }),
    ],
  ];
  await openTool(page, PATH);
  for (const [name, bytes] of files) {
    await runCheck(page, bytes, `${name}.pdf`);
    expect([name, ...(await kinds(page))]).toEqual([name]);
    await page.locator('[data-el="another-btn"]').click();
    await expect(page.locator('[data-panel="drop"]')).toBeVisible();
  }
});

test("full-width punctuation isn't taken for missing words", async ({
  page,
}) => {
  const lines = [
    "「写真」（Photos）、「メモ」（Notes）、「共有アルバム」（iCloud）を使用。",
    "某些功能，例如「雲碟」、「相簿」（Albums）和「尋找」（Find）。",
  ];
  const { chromium } = await import("@playwright/test");
  const browser = await chromium.launch();
  const pdf = async (bar: string) => {
    const p = await browser.newPage();
    await p.setContent(
      `<body style="font:16px sans-serif"><p>${lines.join("</p><p>")}</p>
       <p style="background:#15305a;color:#fff;padding:8px">${lines[0]}</p>
       <p>口座名義は「<span style="position:relative">山田太郎${bar}</span>」（本人）です。</p>`,
    );
    return new Uint8Array(await p.pdf({ format: "A4", printBackground: true }));
  };
  const clean = await pdf("");
  const covered = await pdf(
    '<i style="position:absolute;inset:-2px;background:#000"></i>',
  );
  await browser.close();
  await openTool(page, PATH);
  await runCheck(page, clean);
  await expectKinds(page, "clear", []);
  await page.locator('[data-el="another-btn"]').click();
  await runCheck(page, covered);
  await expectKinds(page, "leak", ["text"]);
});

test("a file redacted on /redact-pdf/ comes back clear", async ({ page }) => {
  await openTool(page, "/redact-pdf/");
  await page.locator('[data-el="file-input"]').setInputFiles({
    name: "plan.pdf",
    mimeType: "application/pdf",
    buffer: Buffer.from(await makeTextPdf(1)),
  });
  const canvas = page.locator('[data-el="stage"]');
  await expect(canvas).toBeVisible();
  await dragBox(page, canvas, { x: 0.1, y: 0.1, w: 0.6, h: 0.2 });
  const saved = page.waitForEvent("download");
  await page.locator('[data-el="apply-btn"]').click();
  const dl = page.locator('[data-el="download-btn"]');
  await expect(dl).toBeVisible();
  await dl.click();
  const bytes = await downloadBytes(await saved);
  await openTool(page, PATH);
  await runCheck(page, bytes);
  await expectKinds(page, "clear", []);
  await expect(page.locator('[data-el="cr-sub"]')).toContainText(
    "no text at all",
  );
});

// ---- The rest ----

test("mentions earlier versions and properties without quoting them", async ({
  page,
}) => {
  await openTool(page, PATH);
  await runCheck(page, await makeLeakyPdf());
  const also = page.locator('[data-el="cr-also"]');
  await expect(also).toContainText("earlier saved version");
  await expect(also).toContainText("document properties");
});

test("names the properties a file has, and an author only when there is one", async ({
  page,
}) => {
  const also = page.locator('[data-el="cr-also-text"]');
  // What a freshly made PDF holds: the software and dates, and nobody's name.
  const plain = await build(() => {});
  const named = await build((doc) => doc.setAuthor("Quentin Quillfeather"));
  await openTool(page, PATH);
  await runCheck(page, plain);
  await expect(also).toHaveText(
    "This file carries document properties (the software that made it and dates).",
  );
  await expect(also).not.toContainText(/author/i);

  await page.locator('[data-el="another-btn"]').click();
  await runCheck(page, named);
  await expect(also).toHaveText(
    "This file carries document properties (the author, the software that made it and dates).",
  );
  // By kind only: the value stays in the file.
  expect(await page.content()).not.toContain("Quillfeather");
});

test("opens a locked file, and says what it couldn't look at", async ({
  page,
}) => {
  const bytes = await encryptWithQpdf(await lineWithName([0, 0, 0]), {
    user: "pw-123",
    owner: "pw-123",
  });
  await openTool(page, PATH);
  await page.locator('[data-el="file-input"]').setInputFiles({
    name: "locked.pdf",
    mimeType: "application/pdf",
    buffer: Buffer.from(bytes),
  });
  await expect(page.locator('[data-panel="password"]')).toBeVisible();
  await page.locator('[data-el="pw-input"]').fill("pw-123");
  await page.locator('[data-el="pw-form"] [type="submit"]').click();
  await expect(page.locator('[data-panel="options"]')).toBeVisible();
  await page.locator('[data-el="apply-btn"]').click();
  await expectKinds(page, "leak", ["text"]);
  await expect(page.locator('[data-el="cr-also"]')).toContainText(
    "couldn't look",
  );
});

test("turns away a file that isn't a PDF, in plain words", async ({ page }) => {
  await openTool(page, PATH);
  await page.locator('[data-el="file-input"]').setInputFiles({
    name: "notes.docx",
    mimeType: "application/octet-stream",
    buffer: Buffer.from("nope"),
  });
  await expect(page.locator('[data-el="err-title"]')).toHaveText(
    "That isn't a PDF",
  );
});

test("sends nothing anywhere", async ({ page, baseURL }) => {
  const origins = watchOrigins(page, baseURL!);
  await openTool(page, PATH);
  await runCheck(page, await lineWithName([0, 0, 0]));
  origins.assertNoneOffOrigin();
});
