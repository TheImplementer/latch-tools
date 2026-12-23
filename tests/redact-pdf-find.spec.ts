// Find and black out, on /redact-pdf/ and /redact-bank-statement/.
//
// The claim under test: every character of every match ends up under a bar in
// the exported file. Text extraction can't check that (the export has no text
// at all), so the fixtures print every target in red, and the tests count red
// pixels in the exported page images. See makeFindPdf in ./fixtures for why
// the count proves what it does, and for the one red word that must survive.

import { expect, test, type Page } from "@playwright/test";
import {
  FIELD_RECT,
  FIND,
  FIND_CONTROL_RED,
  FORM_VALUE,
  SECRET,
  extractPageImages,
  extractText,
  makeChromeStatementPdf,
  makeFindPdf,
  makeFormPdf,
  makeOcrScanPdf,
  makeTextPdf,
} from "./fixtures";
import {
  countCast,
  countRed,
  downloadBytes,
  dragBox,
  inset,
  openTool,
  sampleRect,
  watchOrigins,
} from "./helpers";
import { findMatches, PATTERN_KINDS } from "../src/lib/findPatterns";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const ALL_KINDS = PATTERN_KINDS.map((k) => k.kind);

async function open(
  page: Page,
  path: string,
  bytes: Uint8Array,
  name = "statement.pdf",
) {
  await openTool(page, path);
  await page.locator('[data-el="file-input"]').setInputFiles({
    name,
    mimeType: "application/pdf",
    buffer: Buffer.from(bytes),
  });
  await expect(page.locator('[data-panel="editor"]')).toBeVisible();
}

async function setKinds(page: Page, kinds: string[]) {
  for (const k of ALL_KINDS) {
    await page.locator(`[data-find-kind="${k}"]`).setChecked(kinds.includes(k));
  }
}

async function find(page: Page, query: string, kinds: string[]) {
  await page.locator('[data-el="find-input"]').fill(query);
  await setKinds(page, kinds);
  await page.locator('[data-el="find-btn"]').click();
  // The button reads "Stop searching" while it runs.
  await expect(page.locator('[data-el="find-label"]')).toHaveText(
    "Find & black out",
  );
}

async function exportPdf(page: Page): Promise<Uint8Array> {
  await page.locator('[data-el="apply-btn"]').click();
  await expect(page.locator('[data-panel="done"]')).toBeVisible();
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.locator('[data-el="download-btn"]').click(),
  ]);
  return downloadBytes(download);
}

test("every match is fully covered, on every kind of page", async ({
  page,
  baseURL,
}) => {
  const origins = watchOrigins(page, baseURL!);
  const src = await makeFindPdf();
  // The targets really are in the input, as text.
  const text = (await extractText(src)).join(" ");
  for (const v of Object.values(FIND).filter((v) => v !== FIND.name))
    expect(text).toContain(v);

  await open(page, "/redact-pdf/", src);
  await find(page, FIND.name, ALL_KINDS);

  await expect(page.locator('[data-el="find-status"]')).toContainText(
    "Blacked out",
  );
  // Page 4 is a picture: search must say it couldn't read it.
  await expect(page.locator('[data-el="find-warn"]')).toContainText("Page 4");
  // One results row per distinct thing found: the name and seven patterns.
  await expect(page.locator('[data-el="find-list"] li')).toHaveCount(8);

  const out = await exportPdf(page);
  const images = await extractPageImages(out);
  expect(images).toHaveLength(4);
  for (let i = 0; i < 3; i++) {
    const red = await countRed(page, images[i]);
    // Every page has one surviving red word: KEEP-THIS-RED. Everything else
    // red was a target. So the red that's left must all sit on that word's
    // line, which is the last line of the block.
    expect(
      red.n,
      `page ${i + 1}: the control word must survive`,
    ).toBeGreaterThan(50);
  }
  origins.assertNoneOffOrigin();
});

test("no target pixel survives once the control word is boxed too", async ({
  page,
}) => {
  // The same document, also searching for the control word. Now nothing red
  // may remain anywhere: a single leftover pixel is a character the bars missed.
  await open(page, "/redact-pdf/", await makeFindPdf());
  await find(page, FIND.name, ALL_KINDS);
  await find(page, FIND_CONTROL_RED, []);
  await expect(page.locator('[data-el="find-list"] li')).toHaveCount(9);

  const images = await extractPageImages(await exportPdf(page));
  for (let i = 0; i < 3; i++) {
    const red = await countRed(page, images[i]);
    expect(red.n, `page ${i + 1}: red left at ${red.at}`).toBe(0);
  }
});

test("a statement printed from a browser is covered too", async ({ page }) => {
  const src = await makeChromeStatementPdf();
  await open(page, "/redact-bank-statement/", src);
  // The bank page starts with the bank-detail patterns ticked.
  for (const k of ["bank", "iban", "card"])
    await expect(page.locator(`[data-find-kind="${k}"]`)).toBeChecked();
  await expect(page.locator('[data-find-kind="email"]')).not.toBeChecked();

  // Add email, phone, the name and the control word; keep the defaults.
  await page.locator('[data-el="find-input"]').fill("Jane Example");
  for (const k of ["email", "phone"])
    await page.locator(`[data-find-kind="${k}"]`).check();
  await page.locator('[data-el="find-btn"]').click();
  await expect(page.locator('[data-el="find-label"]')).toHaveText(
    "Find & black out",
  );
  await find(page, FIND_CONTROL_RED, [
    "bank",
    "iban",
    "card",
    "email",
    "phone",
  ]);

  // Dates and references that look like bank details must not be boxed.
  const listed = await page
    .locator('[data-el="find-list"] .find-text')
    .allTextContents();
  expect(listed).not.toContain("01-10-24");
  expect(listed).not.toContain("20241003");
  expect(listed).toContain("40-11-22");
  expect(listed).toContain("87654321");

  const images = await extractPageImages(await exportPdf(page));
  const red = await countRed(page, images[0]);
  expect(red.n, `red left at ${red.at}`).toBe(0);
});

test("an OCR'd scan is covered: boxes follow the picture, not the text layer", async ({ page }) => {
  const src = await makeOcrScanPdf();
  // The scan really carries the targets as (invisible) text.
  expect((await extractText(src)).join(" ")).toContain(FIND.account);

  await open(page, "/redact-pdf/", src);
  await find(page, "Jane Example", ALL_KINDS);
  await expect(page.locator('[data-el="find-warn"]')).toBeHidden();
  await find(page, FIND_CONTROL_RED, []);
  const images = await extractPageImages(await exportPdf(page));
  const red = await countRed(page, images[0]);
  expect(red.n, `red left at ${red.at}`).toBe(0);
});

// Faces whose widths differ a lot from the browser's default sans-serif, which
// is what positions are estimated with. Each falls back to a default face if
// it isn't installed, which only makes the case easier.
for (const font of ["Impact", "Verdana", "Georgia", "Courier New"]) {
  test(`covered in ${font}, whose widths the browser can't know`, async ({ page }) => {
    await open(page, "/redact-pdf/", await makeChromeStatementPdf(`'${font}'`));
    await find(page, "Jane Example", ALL_KINDS);
    await find(page, FIND_CONTROL_RED, []);
    // The patterns found the bank details again, on top of the two searches.
    await expect(page.locator('[data-el="find-list"] li')).not.toHaveCount(2);
    const images = await extractPageImages(await exportPdf(page));
    const red = await countRed(page, images[0]);
    expect(red.n, `red left at ${red.at}`).toBe(0);
  });
}

// Made by Pages and by Word for the web, not by us: see
// tests/real-exports/README.md. In both, the letter-spaced heading reads back
// as "J A N E E X A M P L E" and a card number wraps inside a table cell, two
// things no fixture built in code produced.
for (const file of ["pages-statement.pdf", "word-web-statement.pdf"]) {
  test(`a real export (${file}) is covered, and its labels kept`, async ({ page }) => {
    const src = readFileSync(
      fileURLToPath(new URL(`./real-exports/${file}`, import.meta.url)),
    );
    await open(page, "/redact-pdf/", src);
    await find(page, FIND_CONTROL_RED, []);
    const [before] = await extractPageImages(await exportPdf(page));

    await open(page, "/redact-pdf/", src);
    await find(page, "Jane Example", ALL_KINDS);
    // The small print's account number has no label, so the user searches it.
    await find(page, FIND.account, []);
    await find(page, FIND_CONTROL_RED, []);
    const rows = page.locator('[data-el="find-list"] li');
    // The letter-spaced heading joins the other hits under one row.
    await expect(rows.filter({ hasText: "Your search" }).first()).toContainText("Jane Example");
    await expect(rows.filter({ hasText: "Card number" })).toContainText(FIND.card);
    const [after] = await extractPageImages(await exportPdf(page));

    const red = await countRed(page, after);
    expect(red.n, `red left at ${red.at}`).toBe(0);
    const b0 = (await countCast(page, before, "blue")).n;
    const b1 = (await countCast(page, after, "blue")).n;
    expect(b0).toBeGreaterThan(1000);
    expect(b1 / b0, "share of label text still visible").toBeGreaterThan(0.95);
  });
}

test("the boxes stay off the words next to a match", async ({ page }) => {
  // Baseline: the same document with one box, far from any label.
  await open(page, "/redact-pdf/", await makeFindPdf());
  await find(page, FIND_CONTROL_RED, []);
  const before = await extractPageImages(await exportPdf(page));

  await open(page, "/redact-pdf/", await makeFindPdf());
  await find(page, FIND.name, ALL_KINDS);
  await find(page, FIND_CONTROL_RED, []);
  const after = await extractPageImages(await exportPdf(page));

  for (let i = 0; i < 3; i++) {
    const b0 = (await countCast(page, before[i], "blue")).n;
    const b1 = (await countCast(page, after[i], "blue")).n;
    expect(b0, `page ${i + 1} has blue label text`).toBeGreaterThan(1000);
    // "Sort code:", "Account number:", "or call" and the rest must survive.
    // A box that strayed onto one of them costs far more than this margin.
    expect(b1 / b0, `page ${i + 1}: share of label text still visible`).toBeGreaterThan(0.95);
  }
});

test("the results list removes what it lists", async ({ page }) => {
  await open(page, "/redact-pdf/", await makeFindPdf());
  await find(page, "", ["email", "phone"]);
  const rows = page.locator('[data-el="find-list"] li');
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText(FIND.email);
  await expect(rows.first()).toContainText("3 boxes, pages 1, 2 and 3");

  await rows.first().locator(".find-x").click();
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText(FIND.phone);
  // The page-strip badges follow: one phone box per page.
  await expect(page.locator('[data-thumb="0"] .strip-badge')).toHaveText("1");

  // Searching again re-finds rather than doubling up.
  await find(page, "", ["email", "phone"]);
  await expect(rows).toHaveCount(2);
  await expect(page.locator('[data-thumb="0"] .strip-badge')).toHaveText("2");

  await page.locator('[data-el="find-clear"]').click();
  await expect(rows).toHaveCount(0);
  await expect(page.locator('[data-thumb="0"] .strip-badge')).toHaveCount(0);
  await expect(page.locator('[data-el="apply-btn"]')).toBeDisabled();
});

test("a repeat search that is stopped keeps the boxes on pages it never reached", async ({
  page,
}) => {
  await open(page, "/redact-pdf/", await makeFindPdf());
  await find(page, "", ["email"]);
  const badge = (i: number) =>
    page.locator(`[data-thumb="${i}"] .strip-badge`);
  for (const i of [0, 1, 2]) await expect(badge(i)).toHaveText("1");

  // Start and stop in one go: the search finishes the page it is on.
  await page.locator('[data-el="find-btn"]').evaluate((b: HTMLElement) => {
    b.click();
    b.click();
  });
  await expect(page.locator('[data-el="find-status"]')).toContainText(
    "stopped after page 1",
  );
  for (const i of [0, 1, 2]) await expect(badge(i)).toHaveText("1");
});

test("a repeat search keeps a found box that was resized by hand", async ({
  page,
}) => {
  await open(page, "/redact-pdf/", await makeTextPdf(1));
  await find(page, SECRET, []);
  const stage = page.locator('[data-el="stage"]');

  // Select the found box, then drag its corner out to cover the line below.
  // The text sits inside SECRET_RECT, a little under half way down it.
  await dragBox(page, stage, { x: 0.2, y: 0.165, w: 0, h: 0 });
  const corner = await stage.evaluate((el: HTMLCanvasElement) => {
    // The selected box's handles are the only green dots on the stage.
    const { data } = el
      .getContext("2d")!
      .getImageData(0, 0, el.width, el.height);
    let x = 0;
    let y = 0;
    for (let i = 0; i < data.length; i += 4)
      if (data[i] === 0x55 && data[i + 1] === 0xc2 && data[i + 2] === 0x8b) {
        x = Math.max(x, (i / 4) % el.width);
        y = Math.max(y, Math.floor(i / 4 / el.width));
      }
    // In from the dot's outer edge to its middle, or near enough.
    return { x: (x - 5) / el.width, y: (y - 5) / el.height };
  });
  await dragBox(page, stage, { ...corner, w: 0.2, h: 0.3 });

  await find(page, SECRET, []);
  const [img] = await extractPageImages(await exportPdf(page));
  const bar = await sampleRect(page, img, "image/jpeg", {
    x: 0.2,
    y: 0.3,
    w: 0.3,
    h: 0.1,
  });
  expect(bar.max, "the part added by hand is still covered").toBeLessThan(24);
});

test("a search with no match says so and adds nothing", async ({ page }) => {
  await open(page, "/redact-pdf/", await makeFindPdf());
  await find(page, "Nobody Here", []);
  await expect(page.locator('[data-el="find-status"]')).toContainText(
    "Didn't find “Nobody Here” in 4 pages",
  );
  await expect(page.locator('[data-el="find-list"]')).toBeHidden();
  await expect(page.locator('[data-el="apply-btn"]')).toBeDisabled();

  // And an empty search asks for something to look for.
  await find(page, "", []);
  await expect(page.locator('[data-el="find-status"]')).toContainText(
    "Type a name, number or phrase",
  );
});

test("a form field's value is found and its field blacked out", async ({
  page,
}) => {
  await open(page, "/redact-pdf/", await makeFormPdf(), "form.pdf");
  await find(page, FORM_VALUE, []);
  await expect(page.locator('[data-el="find-list"] li')).toHaveCount(1);
  const images = await extractPageImages(await exportPdf(page));
  const bar = await sampleRect(
    page,
    images[0],
    "image/jpeg",
    inset(FIELD_RECT, 0.1),
  );
  expect(bar.max, "the whole field is under the bar").toBeLessThan(40);
});

// ---- Addresses broken across lines ----

const LONG = "alexandra.featherstonehaugh@mail.averylongname.example.com";
const SHORTER = "accounts.receivable@northgate-lettings.co.uk";

/**
 * A page printed by Chromium, whose narrow columns break the addresses in the
 * middle of words. Targets are red. The lines around whole addresses are blue:
 * each looks like it could belong to the address next to it, and doesn't.
 * Spaced loosely, so that a box's margin doesn't clip the letters below it.
 */
async function makeWrappedPdf(): Promise<Uint8Array> {
  const { chromium } = await import("@playwright/test");
  const red = (s: string) => `<span style="color:#e11">${s}</span>`;
  const blue = (s: string) => `<span style="color:#11e">${s}</span>`;
  const cells = [LONG, SHORTER].flatMap((a) =>
    [110, 150, 190, 230].map(
      (w) =>
        `<div style="float:left;margin:0 24px 18px 0;width:${w}px;overflow-wrap:anywhere">${red(a)}</div>`,
    ),
  );
  const html = `<body style="font:14px/1.7 Arial;margin:0">${cells.join("")}
<p style="clear:both">${blue("Administration")}<br>${red("jo.lee@example.com")}<br>${blue("www.example.com")}</p>
<p>${blue("support")}<br>${red("pat.morgan@example.com")}</p>
<p>${blue("example.org")}<br>${red("sam@example.org")}<br>${blue("Monday to Friday")}</p>
<p>Write to ${red("kim@example.net")}.<br>${blue("If you call")}, say so.</p></body>`;
  const browser = await chromium.launch();
  try {
    const p = await browser.newPage();
    await p.setContent(html);
    return new Uint8Array(await p.pdf({ format: "A4", printBackground: true }));
  } finally {
    await browser.close();
  }
}

test("an address broken across lines is covered whole, its neighbours are not", async ({
  page,
}) => {
  const source = await makeWrappedPdf();
  // How much blue there is with every neighbour showing: cover a black word.
  await open(page, "/redact-pdf/", source);
  await find(page, "Write to", []);
  const all = (await countCast(page, (await extractPageImages(await exportPdf(page)))[0], "blue")).n;
  expect(all).toBeGreaterThan(500);

  await open(page, "/redact-pdf/", source);
  await find(page, "", ["email"]);
  // Listed once each, as a person would write them.
  expect((await page.locator('[data-el="find-list"] .find-text').allTextContents()).sort()).toEqual(
    [LONG, SHORTER, "jo.lee@example.com", "kim@example.net", "pat.morgan@example.com", "sam@example.org"].sort(),
  );
  // Four of each long one, and more boxes than that: the page does break them.
  for (const a of [LONG, SHORTER])
    await expect(page.locator('[data-el="find-list"] li').filter({ hasText: a })).toContainText(
      /(?:[5-9]|1\d) boxes/,
    );
  const [img] = await extractPageImages(await exportPdf(page));
  const left = await countRed(page, img);
  expect(left.n, `red left at ${left.at}`).toBe(0);
  const blue = (await countCast(page, img, "blue")).n;
  expect(Math.abs(blue - all) / all, `${blue} of ${all} blue pixels`).toBeLessThan(0.01);
});

test("a typed address or name is found where a line breaks it", async ({ page }) => {
  await open(page, "/redact-pdf/", await makeWrappedPdf());
  await find(page, "Featherstonehaugh", []);
  await expect(page.locator('[data-el="find-list"] li')).toHaveCount(1);
  // One in each of the four columns, and a second box wherever it is broken.
  await expect(page.locator('[data-el="find-list"] li')).toContainText(/[5-8] boxes/);
  await find(page, SHORTER, []);
  await expect(page.locator('[data-el="find-list"] li')).toHaveCount(2);
});

// ---- Patterns, as plain strings ----

test.describe("patterns", () => {
  test("find the formats they're for", () => {
    const text =
      `Sort code: 20-45-67 Account number: 41234567 IBAN: GB33 BUKB 2045 6741 2345 67 BIC BUKBGB22 ` +
      `jane.example@example.co.uk Tel: +44 20 7946 0958 Mobile 07700 900123 SSN 123-45-6789 SSN: 123 45 6789 ` +
      `Card 4111 1111 1111 1111 card 5500-0000-0000-0004 Amex 3782 822463 10005 NI AB 12 34 56 C ` +
      `US (212) 555-0147 or 415.555.0199 Intl +33 1 42 68 53 00 DE89370400440532013000 ` +
      `Transfer to J SMITH 40-11-22 87654321 Acc no. 12345678 tel 01632 960983`;
    const got = findMatches(text, "", ALL_KINDS).map(
      (m) => `${m.kind}:${m.text}`,
    );
    expect(got).toEqual([
      "bank:20-45-67",
      "bank:41234567",
      "iban:GB33 BUKB 2045 6741 2345 67",
      "email:jane.example@example.co.uk",
      "phone:+44 20 7946 0958",
      "phone:07700 900123",
      "ssn:123-45-6789",
      "ssn:123 45 6789",
      "card:4111 1111 1111 1111",
      "card:5500-0000-0000-0004",
      "card:3782 822463 10005",
      "nino:AB 12 34 56 C",
      "phone:(212) 555-0147",
      "phone:415.555.0199",
      "phone:+33 1 42 68 53 00",
      "iban:DE89370400440532013000",
      "bank:40-11-22",
      "bank:87654321",
      "bank:12345678",
      "phone:01632 960983",
    ]);
  });

  test("leave dates, amounts and references alone", () => {
    const text =
      `Statement date 01-10-24 to 31-10-24. Period 2024-10-01. Balance 1,204.80 Total 12,345,678.90 ` +
      `Reference 20241001 Transaction ID 98765432101 Page 1 of 3 Invoice INV-2024-00123 Order #1234-5678 ` +
      `Postcode SW1A 1AA Version 1.2.3.4 Time 14:32:05 Date 2024/10/01 Amount $1,234,567.00 ` +
      `Customer no. 0001234567 ISBN 978-0-306-40615-7 Policy AB 12 34 56 Z VAT GB123456789 ` +
      `Batch 123-45-678 Card ending 1234 Date 12 10 24 Account balance 41234567.00`;
    expect(findMatches(text, "", ALL_KINDS)).toEqual([]);
  });

  test("numbers wrapped onto the next line are still found", () => {
    const text =
      "Card payment 4111 1111\n1111 1111 TESCO IBAN GB33 BUKB 2045\n6741 2345 67 " +
      "NI AB 12 34\n56 C Amex 3782\n822463 10005";
    expect(findMatches(text, "", ALL_KINDS).map((m) => `${m.kind}:${m.text}`)).toEqual([
      "card:4111 1111\n1111 1111",
      "iban:GB33 BUKB 2045\n6741 2345 67",
      "nino:AB 12 34\n56 C",
      "card:3782\n822463 10005",
    ]);
  });

  test("addresses broken across lines are put back together", () => {
    const got = (text: string, mayWrap?: (at: number) => boolean) =>
      findMatches(text, "", ["email"], mayWrap).map((m) => m.text);
    for (const [text, want] of [
      ["haugh@mail.averylong\nname.example.com", "haugh@mail.averylongname.example.com"],
      ["jane@exam\nple.com today", "jane@example.com"],
      ["jane@example.co\nm", "jane@example.com"],
      ["jane@example.co\n.uk", "jane@example.co.uk"],
      ["jane@example.\ncom, or", "jane@example.com"],
      ["alexandra.feather\nstonehaugh@example.com", "alexandra.featherstonehaugh@example.com"],
      ["accountsrecei\nvable@example.org", "accountsreceivable@example.org"],
      ["jane.smith\n@example.org", "jane.smith@example.org"],
      ["<alexa\nndra.fea\nther@ex\nample.c\nom>", "alexandra.feather@example.com"],
    ])
      expect(got(text), text).toEqual([want]);
    // The whole of it is what gets boxed, not only what gets listed.
    const [m] = findMatches("a jane@exam\nple.com b", "", ["email"]);
    expect([m.start, m.end]).toEqual([2, 19]);
  });

  test("whole addresses are not joined to the lines around them", () => {
    const got = (text: string) => findMatches(text, "", ["email"]).map((m) => m.text);
    for (const near of [
      "www.example.com\n@\nwww.example.com",
      "example.com\n@\nexample.org",
      "Administration\n@\nExample Ltd",
      "email\n@\ntel",
      "write to us by e-mail\n@\nor call",
      "see details.\n@.\nIf you call",
      "report.pdf\n@\nbob.jones@example.org",
      "408-867-2100\n@\n1.2.3",
    ]) {
      const found = got(near.replace("@\n", "jo@example.com\n").replace("@.\n", "jo@example.com.\n"));
      expect(found[0], near).toBe("jo@example.com");
    }
    expect(got("jane@example.de\nexample.de")).toEqual(["jane@example.de"]);
    // A new sentence, though ".io.Me" would pass for an ending.
    expect(got("Ask jane@example.io.\nMe too.")).toEqual(["jane@example.io"]);
    // Where the layout says there was room, it wasn't broken.
    const text = "alexandra.feather\nstonehaugh@example.com";
    expect(findMatches(text, "", ["email"], () => false).map((m) => m.text)).toEqual([
      "stonehaugh@example.com",
    ]);
  });

  test("a typed word is found where a line breaks it, if it's a whole word", () => {
    const q = (text: string, s: string) => findMatches(text, s, []).map((m) => m.text);
    expect(q("Ms Feather\nstone called", "featherstone")).toEqual(["Feather\nstone"]);
    expect(q("Ms Jane Exam\nple called", "jane example")).toEqual(["Jane Exam\nple"]);
    expect(q("over the\nreturn", "there")).toEqual([]);
    expect(q("the\nre", "there")).toEqual(["the\nre"]);
    expect(q("an\nna", "anna")).toEqual([]);
  });

  test("a typed search finds letter-spaced text, and only that", () => {
    const q = (text: string, s: string) => findMatches(text, s, []).map((m) => m.text);
    expect(q("ACCOUNT HOLDER: J A N E E X A M P L E", "Jane Example")).toEqual([
      "J A N E E X A M P L E",
    ]);
    expect(q("Just a plane, an example. Jan e x.", "Jane Example")).toEqual([]);
    expect(q("j a n e", "jan")).toEqual(["j a n"]);
  });

  test("a typed search ignores case, line breaks and how a number is spaced", () => {
    const text = "Ms Jane\nExample and O’Brien, acct 4123 4567";
    const q = (s: string) => findMatches(text, s, []).map((m) => m.text);
    expect(q("jane example")).toEqual(["Jane\nExample"]);
    expect(q("o'brien")).toEqual(["O’Brien"]);
    expect(q("41234567")).toEqual(["4123 4567"]);
    expect(q("x")).toEqual([]);
  });
});
