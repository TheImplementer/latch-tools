// /pdf-metadata-viewer/ shows what a PDF says about itself and lets a person
// change its title, author, subject and keywords. The claims worth proving:
//
//   1. It reads both copies of the properties (Info and XMP) and says when
//      they disagree.
//   2. An edit lands in both copies, checked by pdf.js, which shares no code
//      with the editor.
//   3. The value that was replaced is not left in the file: checked on the
//      EXPANDED output, like the remover's tests, because the fixture also
//      carries an earlier version the way editors leave one.
//   4. Nothing else changes: other fields, the creation date, the rest of the
//      XMP, the pages, attachments.
//   5. A locked file comes back locked as it was, and nothing leaves the
//      browser.

import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { EditIncompleteError, edit, read } from "../src/lib/pdfProperties";
import {
  LEAK,
  decryptWithQpdf,
  encryptWithQpdf,
  expandPdf,
  extractText,
  isEncryptedFile,
  makeIndirectLengthPdf,
  makeLeakyPdf,
  makeXmpPdf,
  permissionsOf,
  rawContains,
  readPdfInfo,
} from "./fixtures";
import { downloadBytes, openTool, watchOrigins } from "./helpers";

const PATH = "/pdf-metadata-viewer/";
const NOW = new Date("2026-12-21T09:30:00Z");

/** XMP the awkward way: values as attributes, a title in two languages. */
const ATTR_XMP = `<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/">
 <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
  <rdf:Description rdf:about=""
    xmlns:dc="http://purl.org/dc/elements/1.1/"
    xmlns:pdf="http://ns.adobe.com/pdf/1.3/"
    xmlns:xmp="http://ns.adobe.com/xap/1.0/"
    pdf:Keywords="OLD-KEYWORD-ATTR" pdf:Producer="KEPT-PRODUCER"
    xmp:ModifyDate="2020-01-01T00:00:00Z">
   <dc:title><rdf:Alt><rdf:li xml:lang="x-default">OLD-XMP-TITLE</rdf:li><rdf:li xml:lang="fr">VIEUX-TITRE</rdf:li></rdf:Alt></dc:title>
   <dc:subject><rdf:Bag><rdf:li>OLD-BAG-ONE</rdf:li><rdf:li>OLD-BAG-TWO</rdf:li></rdf:Bag></dc:subject>
   <xmp:MetadataDate>2020-01-01T00:00:00Z</xmp:MetadataDate>
  </rdf:Description>
 </rdf:RDF>
</x:xmpmeta>
<?xpacket end="w"?>`;

/**
 * XMP as Acrobat 5-era files wrote it (found in a real file on the first
 * sweep): the same values again under pdf: and xap: names, single quotes, no
 * rdf: prefix on "about".
 */
const LEGACY_XMP = `<?xpacket begin='' id='W5M0MpCehiHzreSzNTczkc9d' bytes='1383'?>
<rdf:RDF xmlns:rdf='http://www.w3.org/1999/02/22-rdf-syntax-ns#' xmlns:iX='http://ns.adobe.com/iX/1.0/'>
 <rdf:Description about='' xmlns='http://ns.adobe.com/pdf/1.3/' xmlns:pdf='http://ns.adobe.com/pdf/1.3/'>
  <pdf:ModDate>2003-05-06T07:08:09Z</pdf:ModDate>
  <pdf:Producer>KEPT-LEGACY-PRODUCER</pdf:Producer>
  <pdf:Author>OLD-PDF-AUTHOR</pdf:Author>
  <pdf:Creator>KEPT-LEGACY-CREATOR</pdf:Creator>
  <pdf:Title>OLD-PDF-TITLE</pdf:Title>
 </rdf:Description>
 <rdf:Description about='' xmlns='http://ns.adobe.com/xap/1.0/' xmlns:xap='http://ns.adobe.com/xap/1.0/'>
  <xap:ModifyDate>2003-05-06T07:08:09Z</xap:ModifyDate>
  <xap:Author>OLD-XAP-AUTHOR</xap:Author>
  <xap:Title><rdf:Alt><rdf:li xml:lang='x-default'>OLD-XAP-TITLE</rdf:li></rdf:Alt></xap:Title>
 </rdf:Description>
 <rdf:Description about='' xmlns='http://purl.org/dc/elements/1.1/' xmlns:dc='http://purl.org/dc/elements/1.1/'>
  <dc:creator>OLD-DC-AUTHOR</dc:creator>
  <dc:title>OLD-DC-TITLE</dc:title>
 </rdf:Description>
</rdf:RDF>
<?xpacket end='r'?>`;

// ---- The engine, in Node ---------------------------------------------------

test.describe("engine", () => {
  test("reads both copies and says where they disagree", async () => {
    const r = await read(await makeLeakyPdf());
    expect(r.properties.fields.title).toBe(LEAK.title);
    expect(r.properties.fields.author).toBe(LEAK.author);
    expect(r.properties.fields.subject).toBe("");
    expect(r.properties.hasXmp).toBe(true);
    expect(r.properties.conflicts).toEqual([
      { field: "author", info: LEAK.author, xmp: LEAK.xmpAuthor },
    ]);
    expect(r.properties.facts).toContainEqual({
      label: "Made with",
      value: LEAK.creator,
    });
    expect(r.pages).toBe(1);
    // The inventory the remover uses comes along.
    expect(r.findings.attachments).toEqual([LEAK.attachment]);
    expect(r.findings.updates).toBe(1);
  });

  test("an edit lands in both copies and the old value is gone", async () => {
    const source = await makeLeakyPdf();
    expect(rawContains(source, LEAK.oldTitle)).toBe(true);
    const title = "Żółć & <b> \"quoted\" plan";
    const { bytes, after } = await edit(
      source,
      { title, author: "New Author", keywords: "alpha, beta; gamma" },
      NOW,
    );

    // The editor's own reading.
    expect(after.properties.fields.title).toBe(title);
    expect(after.properties.fields.author).toBe("New Author");
    expect(after.properties.conflicts).toEqual([]);

    // A second opinion.
    const seen = await readPdfInfo(bytes);
    expect(seen.info.Title).toBe(title);
    expect(seen.info.Author).toBe("New Author");
    expect(seen.info.Keywords).toBe("alpha, beta; gamma");
    expect(seen.xmp).toContain(
      "<dc:title><rdf:Alt><rdf:li xml:lang=\"x-default\">Żółć &amp; &lt;b&gt; \"quoted\" plan</rdf:li>",
    );
    expect(seen.xmp).toContain("<rdf:li>New Author</rdf:li>");
    expect(seen.xmp).toContain(
      "<rdf:Bag><rdf:li>alpha</rdf:li><rdf:li>beta</rdf:li><rdf:li>gamma</rdf:li></rdf:Bag>",
    );
    expect(seen.info.ModDate).toBe("D:20261221093000Z");

    // Nothing replaced is left behind, in this version or an earlier one.
    const outX = await expandPdf(bytes);
    for (const gone of [
      LEAK.title,
      LEAK.oldTitle,
      LEAK.author,
      LEAK.xmpAuthor,
      LEAK.deletedComment,
    ]) {
      expect(outX, gone).not.toContain(gone);
    }
    expect(
      new TextDecoder("latin1").decode(bytes).match(/startxref/g),
    ).toHaveLength(1);

    // Everything that wasn't edited is still there.
    for (const kept of [
      LEAK.creator,
      LEAK.historyAgent,
      LEAK.attachmentBody,
      LEAK.commentAuthor,
      LEAK.camera,
    ]) {
      expect(outX, kept).toContain(kept);
    }
    expect(await extractText(bytes)).toEqual(await extractText(source));
  });

  test("only the named fields change, and a cleared one is removed", async () => {
    const source = await makeLeakyPdf();
    const titleOnly = await edit(source, { title: "Just the title" }, NOW);
    // The author disagreement was not ours to settle.
    expect(titleOnly.after.properties.conflicts).toEqual([
      { field: "author", info: LEAK.author, xmp: LEAK.xmpAuthor },
    ]);

    const cleared = await edit(source, { author: "" }, NOW);
    expect(cleared.after.properties.fields.author).toBe("");
    const seen = await readPdfInfo(cleared.bytes);
    expect(seen.info.Author).toBeUndefined();
    expect(seen.xmp).not.toContain("dc:creator");
    expect(seen.info.Title).toBe(LEAK.title);
  });

  test("attribute-form XMP is rewritten, not added to", async () => {
    const source = await makeXmpPdf(ATTR_XMP, {
      Title: "OLD-INFO-TITLE",
      Keywords: "OLD-INFO-KEYWORD",
      CreationDate: "D:20190102030405Z",
    });
    const before = await read(source);
    expect(before.properties.fields.title).toBe("OLD-INFO-TITLE");
    expect(before.properties.conflicts.map((c) => c.field)).toEqual([
      "title",
      "keywords",
    ]);

    const { bytes, after } = await edit(
      source,
      { title: "Fresh title", keywords: "one, two" },
      NOW,
    );
    expect(after.properties.conflicts).toEqual([]);
    const outX = await expandPdf(bytes);
    for (const gone of [
      "OLD-INFO-TITLE",
      "OLD-XMP-TITLE",
      "VIEUX-TITRE",
      "OLD-INFO-KEYWORD",
      "OLD-KEYWORD-ATTR",
      "OLD-BAG-ONE",
      "OLD-BAG-TWO",
      "2020-01-01T00:00:00Z",
    ]) {
      expect(outX, gone).not.toContain(gone);
    }
    const seen = await readPdfInfo(bytes);
    expect(seen.xmp).toContain('pdf:Producer="KEPT-PRODUCER"');
    expect(seen.xmp).toContain('xmp:ModifyDate="2026-12-21T09:30:00Z"');
    expect(seen.xmp).toContain(
      "<xmp:MetadataDate>2026-12-21T09:30:00Z</xmp:MetadataDate>",
    );
    expect(seen.xmp).toContain("<pdf:Keywords>one, two</pdf:Keywords>");
    // The creation date is not ours to change.
    expect(seen.info.CreationDate).toBe("D:20190102030405Z");
  });

  test("old-style XMP: every copy of an edited value goes", async () => {
    const source = await makeXmpPdf(LEGACY_XMP, null);
    // With no Info dictionary, the XMP is what the file says.
    const before = await read(source);
    expect(before.properties.fields.title).toBe("OLD-DC-TITLE");
    expect(before.properties.fields.author).toBe("OLD-DC-AUTHOR");

    const { bytes } = await edit(
      source,
      { title: "New title", author: "New author" },
      NOW,
    );
    const outX = await expandPdf(bytes);
    for (const gone of [
      "OLD-PDF-TITLE",
      "OLD-XAP-TITLE",
      "OLD-DC-TITLE",
      "OLD-PDF-AUTHOR",
      "OLD-XAP-AUTHOR",
      "OLD-DC-AUTHOR",
      "2003-05-06",
    ]) {
      expect(outX, gone).not.toContain(gone);
    }
    // The software names are not the author, and stay.
    expect(outX).toContain("KEPT-LEGACY-PRODUCER");
    expect(outX).toContain("KEPT-LEGACY-CREATOR");
    const seen = await readPdfInfo(bytes);
    expect(seen.info.Title).toBe("New title");
    expect(seen.info.Author).toBe("New author");
  });

  test("a replaced value that lives on under another name is reported", async () => {
    const xmp = ATTR_XMP.replace(
      "<xmp:MetadataDate>",
      "<dc:rights><rdf:Alt><rdf:li xml:lang=\"x-default\">Copyright OLD-INFO-AUTHOR</rdf:li></rdf:Alt></dc:rights><xmp:MetadataDate>",
    );
    const source = await makeXmpPdf(xmp, {
      Title: "OLD-INFO-TITLE",
      Author: "OLD-INFO-AUTHOR",
    });
    const res = await edit(source, { title: "T2", author: "Someone else" }, NOW);
    // The copyright line is not the author field, so it stays, and is named.
    expect(res.lingering).toEqual(["author"]);
    expect(await expandPdf(res.bytes)).toContain("Copyright OLD-INFO-AUTHOR");
    // Nothing lingers when nothing else says it.
    const plain = await edit(await makeLeakyPdf(), { author: "X" }, NOW);
    expect(plain.lingering).toEqual([]);
  });

  test("a PDF that keeps stream lengths in separate objects is edited", async () => {
    const source = makeIndirectLengthPdf();
    const { bytes } = await edit(source, { title: "Lengths inline" }, NOW);
    expect((await readPdfInfo(bytes)).info.Title).toBe("Lengths inline");
    expect(await extractText(bytes)).toEqual([LEAK.body]);
  });

  test("a PDF with no properties at all gets them", async () => {
    const source = await makeXmpPdf(null, null);
    const before = await read(source);
    expect(before.properties.fields).toEqual({
      title: "",
      author: "",
      subject: "",
      keywords: "",
    });
    expect(before.properties.hasXmp).toBe(false);
    const { bytes } = await edit(source, { subject: "A subject" }, NOW);
    const seen = await readPdfInfo(bytes);
    expect(seen.info.Subject).toBe("A subject");
    expect(seen.xmp).toBe(""); // none was there, none is invented
  });

  test("an XMP packet it can't add to is an error, not a half-edit", async () => {
    const source = await makeXmpPdf("<not-xmp>OLD</not-xmp>", { Title: "T" });
    await expect(edit(source, { title: "New" }, NOW)).rejects.toBeInstanceOf(
      EditIncompleteError,
    );
  });
});

// ---- The page, in a browser ------------------------------------------------

async function openFile(page: Page, bytes: Uint8Array, name = "plan.pdf") {
  await page.locator('[data-el="file-input"]').setInputFiles({
    name,
    mimeType: "application/pdf",
    buffer: Buffer.from(bytes),
  });
}

const field = (page: Page, name: string) =>
  page.locator(`input[data-field="${name}"]`);
const el = (page: Page, name: string) => page.locator(`[data-el="${name}"]`);

async function saveAndDownload(page: Page) {
  await el(page, "apply-btn").click();
  await expect(page.locator('[data-panel="done"]')).toBeVisible();
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    el(page, "download-btn").click(),
  ]);
  return {
    bytes: await downloadBytes(download),
    filename: download.suggestedFilename(),
  };
}

test("shows what the file says, and writes nothing until a field changes", async ({
  page,
  baseURL,
}) => {
  const origins = watchOrigins(page, baseURL!);
  const qpdfFetched: string[] = [];
  page.on("request", (r) => {
    if (/qpdf/.test(r.url())) qpdfFetched.push(r.url());
  });

  const source = await makeLeakyPdf();
  await openTool(page, PATH);
  await openFile(page, source);
  await expect(page.locator('[data-panel="options"]')).toBeVisible();

  // What it says, in both copies.
  await expect(field(page, "title")).toHaveValue(LEAK.title);
  await expect(field(page, "author")).toHaveValue(LEAK.author);
  await expect(field(page, "subject")).toHaveValue("");
  await expect(el(page, "pm-conflict")).toContainText(LEAK.author);
  await expect(el(page, "pm-conflict")).toContainText(LEAK.xmpAuthor);
  await expect(el(page, "pm-facts")).toContainText(LEAK.creator);
  await expect(el(page, "pm-facts")).toContainText("PDF version");
  // And what else is in there.
  const extras = el(page, "pm-extras");
  await expect(extras).toContainText("3 recorded steps");
  await expect(extras).toContainText("1 earlier version");
  await expect(extras).toContainText(LEAK.commentAuthor);
  await expect(extras).toContainText(LEAK.camera);
  await expect(extras).toContainText(LEAK.attachment);

  // Looking is not saving.
  await expect(el(page, "apply-btn")).toBeDisabled();
  await expect(el(page, "options-note")).toContainText("Nothing is changed");
  await field(page, "title").fill("Renamed plan");
  await expect(el(page, "apply-btn")).toBeEnabled();
  await expect(field(page, "title")).toHaveClass(/is-changed/);
  await field(page, "title").fill(LEAK.title);
  await expect(el(page, "apply-btn")).toBeDisabled();

  await field(page, "title").fill("Renamed plan");
  await field(page, "author").fill("");
  const { bytes, filename } = await saveAndDownload(page);
  expect(filename).toBe("plan-edited.pdf");
  await expect(el(page, "done-sub")).toContainText("Changed the title.");
  await expect(el(page, "done-sub")).toContainText("Removed the author.");
  await expect(el(page, "done-sub")).toContainText("aren't left behind");

  const seen = await readPdfInfo(bytes);
  expect(seen.info.Title).toBe("Renamed plan");
  expect(seen.info.Author).toBeUndefined();
  expect(seen.xmp).toContain("Renamed plan");
  const outX = await expandPdf(bytes);
  for (const gone of [LEAK.title, LEAK.oldTitle, LEAK.author, LEAK.xmpAuthor]) {
    expect(outX, gone).not.toContain(gone);
  }
  expect(await extractText(bytes)).toEqual(await extractText(source));

  // The edited copy says what it was told to, in one voice and one version.
  await el(page, "another-btn").click();
  await openFile(page, bytes, "plan-edited.pdf");
  await expect(page.locator('[data-panel="options"]')).toBeVisible();
  await expect(field(page, "title")).toHaveValue("Renamed plan");
  await expect(field(page, "author")).toHaveValue("");
  await expect(el(page, "pm-conflict")).toBeHidden();
  await expect(el(page, "pm-extras")).not.toContainText("earlier version");
  await expect(el(page, "apply-btn")).toBeDisabled();

  origins.assertNoneOffOrigin();
  expect(qpdfFetched, "qpdf is only for encrypted files").toEqual([]);
});

test("copies everything it shows as plain text", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (t: string) => {
          (window as unknown as { __copied: string }).__copied = t;
        },
      },
    });
  });
  await openTool(page, PATH);
  await openFile(page, await makeLeakyPdf());
  await expect(page.locator('[data-panel="options"]')).toBeVisible();
  await el(page, "copy-btn").click();
  await expect(el(page, "copy-label")).toHaveText("Copied");
  const text = await page.evaluate(
    () => (window as unknown as { __copied: string }).__copied,
  );
  expect(text).toContain(`Title: ${LEAK.title}`);
  expect(text).toContain(`Author: ${LEAK.author}`);
  expect(text).toContain("Subject: (not set)");
  expect(text).toContain(`Made with: ${LEAK.creator}`);
  expect(text).toContain(LEAK.xmpAuthor);
  expect(text).toContain(LEAK.attachment);
});

for (const [label, user] of [
  ["a password-protected PDF", "hunter2"],
  ["a PDF that restricts editing without a password", ""],
] as const) {
  test(`${label} is edited and comes back locked exactly as it was`, async ({
    page,
  }) => {
    const source = await encryptWithQpdf(await makeLeakyPdf(), {
      user,
      owner: "author-only",
      restrictEditing: true,
    });
    expect(await isEncryptedFile(source)).toBe(true);
    const sourcePerms = await permissionsOf(source, user);
    expect(sourcePerms).not.toBeNull();

    await openTool(page, PATH);
    await openFile(page, source, "locked.pdf");
    if (user) {
      await expect(page.locator('[data-panel="password"]')).toBeVisible();
      await el(page, "pw-input").fill(user);
      await page.locator('[data-panel="password"] button[type="submit"]').click();
    }
    await expect(page.locator('[data-panel="options"]')).toBeVisible();
    await expect(el(page, "file-sub")).toContainText("encrypted");
    await expect(field(page, "title")).toHaveValue(LEAK.title);
    // Its author switched off editing: said before anything is saved.
    await expect(el(page, "pm-warn")).toContainText("switched off editing");

    await field(page, "title").fill("Locked and renamed");
    const { bytes } = await saveAndDownload(page);
    await expect(el(page, "done-sub")).toContainText(
      user ? "same password" : "restrictions are kept",
    );

    expect(await isEncryptedFile(bytes)).toBe(true);
    if (user) expect(await decryptWithQpdf(bytes, "")).toBeNull();
    expect(await decryptWithQpdf(bytes, "nope")).toBeNull();
    expect(await permissionsOf(bytes, user)).toEqual(sourcePerms);

    const plain = (await decryptWithQpdf(bytes, user))!;
    expect((await readPdfInfo(plain)).info.Title).toBe("Locked and renamed");
    expect(await expandPdf(bytes, user)).not.toContain(LEAK.title);
    expect(await extractText(plain)).toEqual([LEAK.body]);
  });
}

test("a PDF with no properties shows empty fields and can be given a title", async ({
  page,
}) => {
  const bare = await makeXmpPdf(null, null);
  await openTool(page, PATH);
  await openFile(page, bare, "bare.pdf");
  await expect(page.locator('[data-panel="options"]')).toBeVisible();
  for (const f of ["title", "author", "subject", "keywords"]) {
    await expect(field(page, f)).toHaveValue("");
  }
  await expect(el(page, "pm-conflict")).toBeHidden();
  await expect(el(page, "pm-extras-block")).toBeHidden();
  await expect(el(page, "pm-warn")).toBeHidden();

  await field(page, "title").fill("A title at last");
  const { bytes } = await saveAndDownload(page);
  expect((await readPdfInfo(bytes)).info.Title).toBe("A title at last");
});

test("a file that isn't a PDF is refused in plain language", async ({
  page,
}) => {
  await openTool(page, PATH);
  await page.locator('[data-el="file-input"]').setInputFiles({
    name: "photo.png",
    mimeType: "image/png",
    buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
  });
  await expect(el(page, "err-title")).toHaveText("That isn't a PDF");
});

test("says so when a replaced value is still in the metadata under another name", async ({
  page,
}) => {
  const xmp = ATTR_XMP.replace(
    "<xmp:MetadataDate>",
    '<dc:rights><rdf:Alt><rdf:li xml:lang="x-default">Copyright OLD-INFO-AUTHOR</rdf:li></rdf:Alt></dc:rights><xmp:MetadataDate>',
  );
  const source = await makeXmpPdf(xmp, {
    Title: "OLD-INFO-TITLE",
    Author: "OLD-INFO-AUTHOR",
  });
  await openTool(page, PATH);
  await openFile(page, source, "rights.pdf");
  await expect(page.locator('[data-panel="options"]')).toBeVisible();
  await field(page, "author").fill("Someone else");
  await saveAndDownload(page);
  await expect(el(page, "done-sub")).toContainText(
    "old author still appears elsewhere",
  );
  await expect(el(page, "done-sub")).not.toContainText("aren't left behind");
});
