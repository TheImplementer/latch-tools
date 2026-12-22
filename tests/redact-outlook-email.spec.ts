// /redact-outlook-email/ is a guide wrapped around the PDF redaction engine.
// What needs proving is what its steps promise about an email: Find starts on
// addresses and phone numbers, boxes them in the header, the signature and the
// quoted thread, and a typed name goes too; then none of it is left in the
// file. The page also says what a printed email carries that you can't see, and
// what Find misses. Those claims came from a browser printout, so they are
// checked on one here. The engine itself is covered in redact-pdf.spec.ts and
// redact-pdf-find.spec.ts.

import { expect, test, type Page } from "@playwright/test";
import {
  countTextItems,
  expandPdf,
  extractPageImages,
  extractText,
  rawContains,
} from "./fixtures";
import {
  downloadBytes,
  dragBox,
  inset,
  openTool,
  sampleRect,
  watchOrigins,
} from "./helpers";
import { findMatches } from "../src/lib/findPatterns";

const PATH = "/redact-outlook-email/";

/** Everything Find's defaults should box in the made-up email. */
const EMAILS = [
  "dan.okafor@example.com",
  "priya.raman@northgate-lettings.example.co.uk",
  "tom_reyes+repairs@example.org",
  "accounts@example.net",
];
const PHONES = ["020 7946 0958", "+44 7700 900123", "(212) 555-0147"];
/** Typed one after the other, as step 2 says. */
const NAMES = ["Okafor", "Priya"];
/** In the file but not on the page: a link's target and the document title. */
const LINK_TOKEN = "TOKEN-9f8e7d6c";
const TITLE = "Dispute with Sam Whitlock";
/** Printed in red like the targets, but nobody's private detail. */
const KEEP = "KEEP-THIS-RED";

/**
 * A two-page email the way a client prints one: header block, message,
 * signature, then the quoted reply running on to page 2. Every target is red
 * and nothing else is, except KEEP, so red left over means a target showing.
 */
async function makeEmailPdf(): Promise<Uint8Array> {
  const { PDFDocument, PDFString, StandardFonts, rgb } = await import("pdf-lib");
  const doc = await PDFDocument.create();
  doc.setTitle(TITLE);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const size = 10.5;
  const targets = [...EMAILS, ...PHONES, ...NAMES, KEEP];
  const split = new RegExp(
    `(${targets.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`,
  );

  const pages = [
    [
      "Re: Boiler repair at 14 Sample Street",
      "From: Priya Raman <priya.raman@northgate-lettings.example.co.uk>",
      "Sent: 9 December 2026 14:12",
      "To: Dan Okafor <dan.okafor@example.com>; Tom Reyes <tom_reyes+repairs@example.org>",
      "Cc: Accounts <accounts@example.net>",
      "",
      "Hi Dan,",
      `The engineer confirmed the fault on Monday. Reference ${KEEP}.`,
      "We will refund the 180.00 call-out charge to Mr Okafor this week.",
      "Join the call",
      "",
      "Priya Raman",
      "Direct 020 7946 0958 | Mobile +44 7700 900123",
      "priya.raman@northgate-lettings.example.co.uk",
    ],
    [
      "From: Dan Okafor <dan.okafor@example.com>",
      "Sent: 8 December 2026 09:40",
      "To: Priya Raman <priya.raman@northgate-lettings.example.co.uk>",
      "Subject: Boiler repair at 14 Sample Street",
      "",
      "Hello Priya, the heating has been off since Friday.",
      "My New York number until the 12th is (212) 555-0147.",
      "Dan Okafor",
    ],
  ];

  for (const lines of pages) {
    const page = doc.addPage([595, 842]);
    let y = 770;
    for (const line of lines) {
      let x = 50;
      for (const part of line.split(split)) {
        if (!part) continue;
        const color = targets.includes(part) ? rgb(0.93, 0.1, 0.1) : rgb(0.1, 0.1, 0.1);
        page.drawText(part, { x, y, size, font, color });
        x += font.widthOfTextAtSize(part, size);
      }
      if (line === "Join the call") {
        page.node.addAnnot(
          doc.context.register(
            doc.context.obj({
              Type: "Annot",
              Subtype: "Link",
              Rect: [50, y - 3, x, y + size],
              Border: [0, 0, 0],
              A: {
                S: "URI",
                URI: PDFString.of(`https://meet.example.com/j/1?pwd=${LINK_TOKEN}`),
              },
            }),
          ),
        );
      }
      y -= 22;
    }
  }
  return doc.save();
}

/**
 * Whether `s` is anywhere in the file, stored or decompressed: as plain bytes,
 * as a PDF string with its brackets escaped, as hex, or as UTF-16.
 */
async function fileHolds(bytes: Uint8Array, s: string): Promise<boolean> {
  if (rawContains(bytes, s)) return true;
  const all = await expandPdf(bytes);
  const hex = Buffer.from(s, "latin1").toString("hex");
  const utf16 = Buffer.from(s, "utf16le").swap16();
  const lower = all.toLowerCase();
  return (
    all.includes(s) ||
    all.includes(s.replace(/[()\\]/g, "\\$&")) ||
    lower.includes(hex) ||
    lower.includes(utf16.toString("hex")) ||
    all.includes(utf16.toString("latin1"))
  );
}

/** Pixels with a clear red cast in an exported page image. */
async function countRed(page: Page, jpeg: Uint8Array): Promise<number> {
  return page.evaluate(async (b64) => {
    const buf = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const bmp = await createImageBitmap(new Blob([buf], { type: "image/jpeg" }));
    const c = document.createElement("canvas");
    c.width = bmp.width;
    c.height = bmp.height;
    const ctx = c.getContext("2d")!;
    ctx.drawImage(bmp, 0, 0);
    const { data } = ctx.getImageData(0, 0, c.width, c.height);
    let n = 0;
    for (let i = 0; i < data.length; i += 4)
      if (data[i] - data[i + 1] > 50 && data[i] - data[i + 2] > 50) n++;
    return n;
  }, Buffer.from(jpeg).toString("base64"));
}

async function openEmail(page: Page, bytes: Uint8Array, name: string) {
  await openTool(page, PATH);
  await page.locator('[data-el="file-input"]').setInputFiles({
    name,
    mimeType: "application/pdf",
    buffer: Buffer.from(bytes),
  });
  await expect(page.locator('[data-panel="editor"]')).toBeVisible();
}

async function pressFind(page: Page, query = "") {
  await page.locator('[data-el="find-input"]').fill(query);
  await page.locator('[data-el="find-btn"]').click();
  await expect(page.locator('[data-el="find-status"]')).toContainText("Blacked out");
  await expect(page.locator('[data-el="find-label"]')).toHaveText("Find & black out");
}

const foundTexts = (page: Page) =>
  page.locator('[data-el="find-list"] .find-text').allTextContents();

async function exportPdf(page: Page) {
  await expect(page.locator('[data-el="apply-label"]')).toContainText(
    "Redact email & download",
  );
  await page.locator('[data-el="apply-btn"]').click();
  await expect(page.locator('[data-panel="done"]')).toBeVisible();
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.locator('[data-el="download-btn"]').click(),
  ]);
  return { name: download.suggestedFilename(), bytes: await downloadBytes(download) };
}

test("the steps take every address, number and name out of an email", async ({
  page,
  baseURL,
}) => {
  const origins = watchOrigins(page, baseURL!);
  const source = await makeEmailPdf();
  const secrets = [...EMAILS, ...PHONES, ...NAMES, LINK_TOKEN, TITLE];
  // The checks at the end mean nothing unless they can find each one here.
  for (const s of secrets)
    expect(await fileHolds(source, s), `source must hold ${s}`).toBe(true);

  await openEmail(page, source, "Re boiler repair.pdf");
  await expect(page.locator("h1")).toHaveText("How to redact an email in Outlook");

  // Step 2: addresses and phone numbers are already ticked, and nothing else.
  const ticked = await page
    .locator("[data-find-kind]:checked")
    .evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.findKind));
  expect(ticked).toEqual(["email", "phone"]);

  await pressFind(page);
  expect((await foundTexts(page)).sort()).toEqual([...EMAILS, ...PHONES].sort());
  for (const [i, name] of NAMES.entries()) {
    await pressFind(page, name);
    await expect(page.locator('[data-el="find-list"] li')).toHaveCount(
      EMAILS.length + PHONES.length + i + 1,
    );
  }

  const out = await exportPdf(page);
  // The page warns that the file name is carried over.
  expect(out.name).toBe("Re boiler repair-redacted.pdf");
  expect(await countTextItems(out.bytes)).toEqual([0, 0]);
  for (const s of secrets)
    expect(await fileHolds(out.bytes, s), `${s} must be gone`).toBe(false);

  // And covered in the picture: the only red left is the word that stays.
  const [first, second] = await extractPageImages(out.bytes);
  expect(await countRed(page, first), KEEP).toBeGreaterThan(50);
  expect(await countRed(page, second), "page 2, the quoted reply").toBe(0);
  await page.goto("about:blank");
  origins.assertNoneOffOrigin();
});

// The same check with KEEP covered as well, so page 1 has to reach zero too.
test("page 1 has no target showing once the control word is covered", async ({
  page,
}) => {
  await openEmail(page, await makeEmailPdf(), "email.pdf");
  await pressFind(page);
  for (const q of [...NAMES, KEEP]) await pressFind(page, q);
  const images = await extractPageImages((await exportPdf(page)).bytes);
  expect(images).toHaveLength(2);
  for (const img of images) expect(await countRed(page, img)).toBe(0);
});

// ---- A real browser printout ----

const WRAPPED = "alexandra.featherstonehaugh@mail.averylongname.example.com";
const WHOLE = "tom@example.org";
const MAIL_URL = "https://mail.example.com/inbox/id/AAQkADk0";

/**
 * An email printed to PDF by Chromium with headers and footers on. The Cc
 * column is narrow, so the long address breaks in the middle of a word.
 */
async function printEmail(): Promise<Uint8Array> {
  const { chromium } = await import("@playwright/test");
  const html = `<!doctype html><title>Mail - Priya Raman</title>
<body style="font:14px Arial;margin:0">
<p>To: Tom &lt;${WHOLE}&gt;</p>
<div style="width:200px;overflow-wrap:anywhere">Cc ${WRAPPED}</div>
<p><a href="https://meet.example.com/j/1?pwd=${LINK_TOKEN}">Join the meeting</a></p>
<p><span style="background:#000;color:#000">HIGHLIGHTED-BLACK</span></p>
<p><span style="color:#fff">TURNED-WHITE</span></p>
</body>`;
  const browser = await chromium.launch();
  try {
    const p = await browser.newPage();
    await p.route("**/*", (r) => r.fulfill({ contentType: "text/html", body: html }));
    await p.goto(MAIL_URL);
    return new Uint8Array(
      await p.pdf({
        format: "A4",
        printBackground: true,
        displayHeaderFooter: true,
        margin: { top: "80px", bottom: "80px", left: "50px", right: "50px" },
      }),
    );
  } finally {
    await browser.close();
  }
}

test("a browser printout carries what the page says, until it is redacted", async ({
  page,
}) => {
  const source = await printEmail();
  const text = (await extractText(source)).join(" ");
  // Highlighting and white text don't remove anything, and the browser adds
  // the page's title and address.
  for (const s of ["HIGHLIGHTED-BLACK", "TURNED-WHITE", "Mail - Priya Raman", MAIL_URL])
    expect(text).toContain(s);
  // The link's address is in the file, though the page shows only its label.
  expect(text).not.toContain(LINK_TOKEN);
  expect(await fileHolds(source, LINK_TOKEN)).toBe(true);

  await openEmail(page, source, "printed.pdf");
  await pressFind(page);
  // The page says an address split over two lines can be missed. If Find
  // learns to join them, this fails: change the copy in step 3 and the FAQ.
  const found = await foundTexts(page);
  expect(found).toContain(WHOLE);
  expect(found).not.toContain(WRAPPED);
  // Depending on where the line breaks, one half can still look like an address.
  const half = findMatches("haugh@mail.averylong\nname.example.com", "", ["email"]);
  expect(half.map((m) => m.text)).toEqual(["haugh@mail.averylong"]);

  // Step 3: box it by hand. The Cc block sits in the top left of the page.
  const cc = { x: 0.05, y: 0.13, w: 0.5, h: 0.08 };
  await dragBox(page, page.locator('[data-el="stage"]'), cc);
  const { bytes } = await exportPdf(page);
  expect(await countTextItems(bytes)).toEqual([0]);
  const [img] = await extractPageImages(bytes);
  const bar = await sampleRect(page, img, "image/jpeg", inset(cc));
  expect(bar.max, "the Cc block must be black").toBeLessThan(24);
  for (const s of ["HIGHLIGHTED-BLACK", "TURNED-WHITE", LINK_TOKEN, MAIL_URL, "featherstone"])
    expect(await fileHolds(bytes, s), `${s} must be gone`).toBe(false);
});

test("the visible FAQ and steps say what the structured data says", async ({
  page,
}) => {
  await page.goto(PATH);
  const graph = JSON.parse(
    (await page.locator('script[type="application/ld+json"]').textContent())!,
  )["@graph"] as Record<string, any>[];
  const squash = (s: string) => s.replace(/\s+/g, " ").trim();
  const read = (sel: string) =>
    page.locator(sel).evaluateAll((els) => els.map((e) => e.textContent ?? ""));

  const faq = graph.find((g) => g["@type"] === "FAQPage")!.mainEntity;
  expect(faq.length).toBeGreaterThan(4);
  expect((await read(".faq-q")).map(squash)).toEqual(faq.map((f: any) => f.name));
  expect((await read(".faq-a")).map(squash)).toEqual(
    faq.map((f: any) => f.acceptedAnswer.text),
  );

  const steps = graph.find((g) => g["@type"] === "HowTo")!.step;
  expect((await read(".howto-step h4")).map(squash)).toEqual(steps.map((s: any) => s.name));
  expect((await read(".howto-step p")).map(squash)).toEqual(steps.map((s: any) => s.text));

  // The guide's own jumps have somewhere to land.
  for (const id of ["save-as-pdf", "attachments"]) {
    await expect(page.locator(`a[href="#${id}"]`).first()).toBeVisible();
    await expect(page.locator(`#${id}`)).toHaveCount(1);
  }
});
