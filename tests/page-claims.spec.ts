// What the pages say, held against what they do.
//
// The site used to tell people to load a page, switch off their connection and
// redact a document. That fails: the PDF code only downloads once a file is
// chosen. So the claims that remain are tested here as claims: what works with
// the network gone, what a tool asks the network for, and what the bank
// statement search does and doesn't recognise.

import { expect, test, type Page } from "@playwright/test";
import { FIND, makeTestPng } from "./fixtures";
import { dragBox, openTool } from "./helpers";
import { makeRar } from "./rar-fixtures";

const el = (page: Page, name: string) => page.locator(`[data-el="${name}"]`);

async function pdfOf(lines: string[]): Promise<Buffer> {
  const { PDFDocument } = await import("pdf-lib");
  const doc = await PDFDocument.create();
  const page = doc.addPage([595, 842]);
  lines.forEach((l, i) => page.drawText(l, { x: 60, y: 760 - i * 30, size: 13 }));
  return Buffer.from(await doc.save());
}

const choosePdf = (page: Page, buffer: Buffer) =>
  el(page, "file-input").setInputFiles({
    name: "statement.pdf",
    mimeType: "application/pdf",
    buffer,
  });

const choosePhoto = (page: Page) =>
  el(page, "file-input").setInputFiles({
    name: "photo.png",
    mimeType: "image/png",
    buffer: Buffer.from(makeTestPng(600, 400)),
  });

// ---- What the pages say ----

const PAGES = [
  "about",
  "privacy-policy",
  "redact-pdf",
  "redact-bank-statement",
  "redact-tax-return",
  "redact-outlook-email",
  "subject-access-request-redaction",
  "check-pdf-redaction",
  "flatten-pdf",
  "remove-metadata-from-pdf",
  "unredact-pdf",
  "redact-word-document",
  "blur-image",
  "blur-face",
  "blur-license-plate",
  "pixelate-image",
  "redact-image",
  "image-to-base64",
  "base64-to-image",
];

test("no page tells someone to disconnect, and structured data says what the page says", async ({
  page,
}) => {
  const squash = (s: string) => s.replace(/\s+/g, " ").trim();
  const read = async (sel: string) =>
    (
      await page
        .locator(sel)
        .evaluateAll((els) => els.map((e) => e.textContent ?? ""))
    ).map(squash);

  for (const name of PAGES) {
    await page.goto(`/${name}/`, { waitUntil: "domcontentloaded" });
    // Everything but the code: a script may well call disconnect() on something.
    const html = await page.evaluate(() => {
      const copy = document.documentElement.cloneNode(true) as HTMLElement;
      copy
        .querySelectorAll('script:not([type="application/ld+json"])')
        .forEach((script) => script.remove());
      return copy.outerHTML;
    });
    expect(html, name).not.toMatch(
      /disconnect|go offline|(switch|turn)(ing)? off your (internet|connection|wi-?fi)/i,
    );

    const graph = (
      await page.locator('script[type="application/ld+json"]').allTextContents()
    ).flatMap((t) => JSON.parse(t)["@graph"]) as Record<string, any>[];
    const faq = graph.find((g) => g["@type"] === "FAQPage")?.mainEntity as
      | any[]
      | undefined;
    if (faq) {
      expect(await read(".faq-q"), name).toEqual(faq.map((f) => f.name));
      expect(await read(".faq-a"), name).toEqual(
        faq.map((f) => f.acceptedAnswer.text),
      );
    }
    const steps = graph.find((g) => g["@type"] === "HowTo")?.step as
      | any[]
      | undefined;
    // The Word guide writes its steps out as whole sections instead.
    if (steps && name !== "redact-word-document") {
      expect(await read(".howto-step :is(h3, h4)"), name).toEqual(steps.map((s) => s.name));
      expect(await read(".howto-step p"), name).toEqual(steps.map((s) => s.text));
    }
  }
});

for (const path of [
  "/redact-pdf/",
  "/redact-bank-statement/",
  "/redact-tax-return/",
  "/redact-outlook-email/",
  "/subject-access-request-redaction/",
]) {
  test(`${path} names the buttons in its last step`, async ({ page }) => {
    await page.goto(path);
    const last = page.locator(".howto-step").last();
    await expect(last).toContainText("Create redacted PDF");
    await expect(last).toContainText("Download redacted PDF");
  });
}

test("how it works opens from the keyboard, before a file is chosen", async ({
  page,
}) => {
  await openTool(page, "/redact-bank-statement/");
  const how = page.locator("details.trust");
  const summary = how.locator("summary");
  await expect(how.locator("a").first()).toBeHidden();
  await summary.focus();
  await page.keyboard.press("Enter");
  await expect(how).toHaveAttribute("open", "");
  await expect(how.locator("a")).toHaveCount(3);
  // The links open beside the page, so nobody loses a document half done.
  for (const a of await how.locator("a").all())
    await expect(a).toHaveAttribute("target", "_blank");
  await expect(summary).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(how.locator("a").first()).toBeHidden();
});

// ---- What works without a connection ----
//
// Requests to a server are refused, and only those. setOffline() and a "**/*"
// route also block blob: URLs in Playwright's WebKit, which losing the
// connection doesn't do (checked by stopping the server).

const cutNetwork = (page: Page) => page.route(/^https?:/, (r) => r.abort());

test("one image can be blurred and saved with the network gone", async ({
  page,
}) => {
  await openTool(page, "/blur-image/");
  await page.waitForLoadState("networkidle");
  await cutNetwork(page);
  await choosePhoto(page);
  await expect(el(page, "stage")).toBeVisible();
  await dragBox(page, el(page, "stage"), { x: 0.2, y: 0.2, w: 0.4, h: 0.4 });
  await el(page, "apply-btn").click();
  const saved = page.waitForEvent("download");
  await el(page, "download-btn").click();
  expect((await saved).suggestedFilename()).toBe("photo-blurred.png");
});

test("Base64 encodes and decodes with the network gone", async ({ page }) => {
  const png = Buffer.from(makeTestPng(60, 40));
  await page.goto("/image-to-base64/", { waitUntil: "networkidle" });
  await cutNetwork(page);
  await page.locator('input[type="file"]').first().setInputFiles({
    name: "photo.png",
    mimeType: "image/png",
    buffer: png,
  });
  await page.locator("#convert-btn").click();
  await expect(page.locator("#state-done")).toBeVisible();
  await page.unroute(/^https?:/);

  await page.goto("/base64-to-image/", { waitUntil: "networkidle" });
  await cutNetwork(page);
  await page.locator("#b64-input").fill(png.toString("base64"));
  await page.locator("#convert-btn").click();
  await expect(page.locator("#state-done")).toBeVisible();
  const saved = page.waitForEvent("download");
  await page.locator("#download-btn").click();
  await saved;
});

// ---- What the tools ask the network for ----
//
// The README and the privacy policy both say that using a tool only downloads
// this site's own files. The analytics script is added at the edge on the live
// site, so it isn't here and this can't say anything about it.

test("using a tool only downloads this site's own files", async ({
  page,
  baseURL,
}) => {
  const seen: { method: string; url: URL; body: string | null }[] = [];
  page.on("request", (r) => {
    if (/^(data|blob):/.test(r.url())) return;
    seen.push({ method: r.method(), url: new URL(r.url()), body: r.postData() });
  });

  await openTool(page, "/redact-pdf/");
  const loaded = seen.length;
  await choosePdf(page, await pdfOf(["Prepared for Jane Example"]));
  await el(page, "find-input").fill("Jane Example");
  await el(page, "find-btn").click();
  await expect(el(page, "find-list").locator("li")).toHaveCount(1);
  await el(page, "apply-btn").click();
  await expect(page.locator('[data-panel="done"]')).toBeVisible();
  // The PDF code arrives on first use, which is why no page can promise that
  // the tool works once it has loaded.
  expect(seen.length).toBeGreaterThan(loaded);

  // The two tools with a fetch() of their own: face finding and RAR.
  await openTool(page, "/blur-face/");
  await choosePhoto(page);
  await el(page, "detect-btn").click();
  await expect
    .poll(() => seen.some((r) => r.url.pathname.endsWith(".onnx")), {
      timeout: 60_000,
    })
    .toBe(true);

  await openTool(page, "/rar-to-zip/");
  await el(page, "file-input").setInputFiles({
    name: "secret-archive.rar",
    mimeType: "",
    buffer: Buffer.from(
      makeRar([{ name: "a.txt", data: new TextEncoder().encode("hello") }]),
    ),
  });
  await el(page, "convert-btn").click();
  await expect(el(page, "download-btn")).toBeVisible();

  for (const r of seen) {
    expect(r.method, r.url.href).toBe("GET");
    expect(r.body, r.url.href).toBeNull();
    expect(r.url.origin).toBe(new URL(baseURL!).origin);
    expect(r.url.href).not.toMatch(/jane|statement\.pdf|photo\.png|secret-archive/i);
  }
});

// ---- What the bank statement search recognises ----

async function pressFind(page: Page, query = "") {
  await el(page, "find-input").fill(query);
  await el(page, "find-btn").click();
  await expect(el(page, "find-label")).toHaveText("Find & black out");
  await expect(el(page, "find-status")).not.toHaveText("");
  return el(page, "find-list").locator(".find-text").allTextContents();
}

test("the bank page finds labelled UK details, and says it is UK only", async ({
  page,
}) => {
  await openTool(page, "/redact-bank-statement/");
  await choosePdf(
    page,
    await pdfOf([
      `Sort code: ${FIND.sortCode}`,
      `Account number: ${FIND.account}`,
      "Statement period 01-10-24 to 31-10-24",
      "Reference 20241003",
    ]),
  );
  await expect(page.locator('[data-panel="editor"]')).toBeVisible();
  for (const kind of ["bank", "iban", "card"])
    await expect(page.locator(`[data-find-kind="${kind}"]`)).toBeChecked();
  await expect(
    page.locator('label:has([data-find-kind="bank"])'),
  ).toHaveText(/UK sort codes & account numbers/);
  expect((await pressFind(page)).sort()).toEqual(
    [FIND.sortCode, FIND.account].sort(),
  );
});

test("longer US numbers are only found by typing them, as the page says", async ({
  page,
}) => {
  await openTool(page, "/redact-bank-statement/");
  await choosePdf(
    page,
    await pdfOf(["Routing number: 021000021", "Account number: 000123456789"]),
  );
  await expect(page.locator('[data-panel="editor"]')).toBeVisible();
  expect(await pressFind(page)).toEqual([]);
  expect(await pressFind(page, "000123456789")).toEqual(["000123456789"]);
  expect((await pressFind(page, "021000021")).sort()).toEqual([
    "000123456789",
    "021000021",
  ]);
});

test("a scanned statement finds nothing and says which page it couldn't read", async ({
  page,
}) => {
  const { PDFDocument } = await import("pdf-lib");
  const doc = await PDFDocument.create();
  const img = await doc.embedPng(makeTestPng(600, 800));
  doc.addPage([595, 842]).drawImage(img, { x: 40, y: 40, width: 515, height: 760 });
  await openTool(page, "/redact-bank-statement/");
  await choosePdf(page, Buffer.from(await doc.save()));
  await expect(page.locator('[data-panel="editor"]')).toBeVisible();
  expect(await pressFind(page)).toEqual([]);
  await expect(el(page, "find-warn")).toBeVisible();
});
