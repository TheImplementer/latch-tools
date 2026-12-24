// The three email pages: /eml-to-pdf/, /msg-to-pdf/ and /winmail-dat-opener/.

import { expect, test, type Page } from "@playwright/test";
import { inflateSync } from "node:zlib";
import JSZip from "jszip";
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFRawStream, PDFString } from "pdf-lib";
import { decodeText } from "../src/lib/codepages";
import { openEmail, safeName } from "../src/lib/email";
import { unfoldRtf, unpackRtf } from "../src/lib/rtf";
import {
  ascii,
  concat,
  FOLDED,
  makeCompound,
  makeEml,
  makeMsg,
  makeTnef,
  packRtf,
  PNG,
  type MsgSpec,
  type Prop,
} from "./email-fixtures";
import { extractText } from "./fixtures";
import { downloadBytes, openTool } from "./helpers";

const PDF = ascii("%PDF-1.4 " + "quote ".repeat(900));
const HTML = `<html><head><style>.k{color:#c00}@import url(https://off.example/a.css);.bg{background:url("https://off.example/b.png")}@media (prefers-color-scheme:dark){p{color:#fff!important}}</style></head>
<body><div style="display:none">hidden preview line</div>
<p class="k bg">Hello Tom, the total is £420 日本語 😀</p>
<p>Write to <a href="https://example.com/pay?a=1">pay online</a> or accounts@northgate.example.com today.</p>
<img src="cid:logo@1" width="120" height="60" alt="logo">
<img src="https://off.example/open.gif" width="1" height="1"><img src="//off.example/hero.png" alt="Spring sale">
<script>parent.pwned=1</script><img src="x" onerror="parent.pwned=1"><a href="javascript:parent.pwned=1" onclick="parent.pwned=1">bad link</a>
<iframe src="https://off.example/"></iframe><form action="https://off.example/"><input name="q"><button>Send</button></form>
<meta http-equiv="refresh" content="0;url=https://off.example/"><svg onload="parent.pwned=1"></svg></body></html>`;

const NOTE = makeEml({
  text: "The attached one says hello.",
  headers: ["From: Ana <ana@example.com>", "To: b@example.com", "Subject: Forwarded note", "Date: Mon, 21 Dec 2026 09:00:00 +0000"],
});
const EML = makeEml({
  html: HTML,
  text: "plain copy",
  attachments: [
    { name: "logo.png", type: "image/png", bytes: PNG, cid: "logo@1" },
    { name: "quote.pdf", type: "application/pdf", bytes: PDF },
    { name: "quote.pdf", type: "application/pdf", bytes: ascii("second") },
    { name: "note.eml", type: "message/rfc822", bytes: NOTE },
  ],
});

const person = (name: string, email: string, kind: number): Prop[] => [
  [0x3001, 0x1f, name],
  [0x39fe, 0x1f, email],
  [0x0c15, 0x03, kind],
];
const INNER: MsgSpec = {
  props: [[0x001a, 0x1f, "IPM.Note"], [0x0037, 0x1f, "Inner email"], [0x1000, 0x1f, "Text of the inner one."]],
};
const MSG: MsgSpec = {
  props: [
    [0x001a, 0x1f, "IPM.Note"],
    [0x0037, 0x1f, "Lunch – Friday"],
    [0x0c1a, 0x1f, "Zoë Marchetti"],
    [0x0c1f, 0x1f, "/O=NORTHGATE/OU=EXCHANGE/CN=ZOE"],
    [0x5d01, 0x1f, "zoe@example.com"],
    [0x0039, 0x40, new Date("2026-12-22T10:02:00Z")],
    [0x3fde, 0x03, 1252],
    [0x1000, 0x1f, "plain copy"],
    [0x1009, 0x102, packRtf(FOLDED)],
  ],
  recipients: [
    person("Tom Okafor", "tom@example.org", 1),
    person("Priya Raman", "priya@example.com", 2),
    person("Quiet Person", "quiet@example.com", 3),
  ],
  attachments: [
    [[0x3705, 0x03, 1], [0x3707, 0x1f, "quote.pdf"], [0x370e, 0x1f, "application/pdf"], [0x3701, 0x102, PDF]],
    [[0x3705, 0x03, 7], [0x3707, 0x1f, "Shared plan.docx"]],
    { props: [[0x3705, 0x03, 5], [0x3001, 0x1f, "Inner email"]], message: INNER },
  ],
};

const el = (page: Page, name: string) => page.locator(`[data-el="${name}"]`);

async function openFile(page: Page, path: string, name: string, bytes: Uint8Array) {
  await openTool(page, path);
  await el(page, "file-input").setInputFiles({ name, mimeType: "", buffer: Buffer.from(bytes) });
  await expect(el(page, "file-name")).toHaveText(name);
  await el(page, "open-btn").click();
}
async function savePdf(page: Page) {
  const [d] = await Promise.all([page.waitForEvent("download"), el(page, "pdf-btn").click()]);
  return { name: d.suggestedFilename(), bytes: await downloadBytes(d) };
}

test("an EML opens, runs nothing, loads nothing, and saves as a searchable PDF", async ({ page, baseURL }) => {
  const outside: string[] = [];
  page.on("request", (r) => {
    if (!/^(data:|blob:|about:)/.test(r.url()) && !r.url().startsWith(`${baseURL}/`)) outside.push(r.url());
  });
  await openFile(page, "/eml-to-pdf/", "Quote.eml", EML);

  await expect(el(page, "subject")).toHaveText("Quote — £420 😀");
  await expect(el(page, "people")).toContainText("Zoë Marchetti <zoe@example.com>");
  await expect(el(page, "people")).toContainText("team@example.net");
  await expect(el(page, "back-btn")).toBeHidden();
  await expect(el(page, "notes")).toContainText("2 pictures are stored on websites");

  const body = page.frameLocator('[data-el="frame"] iframe').locator("body");
  await expect(body).toContainText("Hello Tom, the total is £420 日本語 😀");
  await expect(body).toContainText("Spring sale");
  await expect(body.locator("img")).toHaveCount(1);
  await expect(body.locator("script, iframe, form, input, svg, meta, [onclick], [onerror], [href]")).toHaveCount(0);
  await expect(page.locator('[data-el="frame"] iframe')).toHaveAttribute("sandbox", "allow-same-origin");
  // The dark-mode rule is gone, the ordinary one is not.
  expect(await body.locator("p").first().evaluate((p) => getComputedStyle(p).color)).toBe("rgb(204, 0, 0)");

  const pdf = await savePdf(page);
  expect(pdf.name).toBe("Quote.pdf");
  await expect(el(page, "status")).toContainText("Download started: Quote.pdf · 1 page");
  // The attached files are only named in the PDF, and the picture in the
  // message, which is in it, isn't counted as one of them.
  await expect(el(page, "status")).toContainText(/(The attachment isn't|The \d attachments aren't) in the PDF/);
  await expect(el(page, "next").getByRole("link")).toHaveAttribute("href", "/redact-outlook-email/");
  const text = (await extractText(pdf.bytes)).join(" ").replace(/\s+/g, " ");
  for (const t of ["Quote — £420 😀", "zoe@example.com", "the total is £420 日本語 😀", "accounts@northgate.example.com", "quote.pdf"])
    expect(text).toContain(t);
  expect(text).not.toContain("hidden preview line");

  // The page really is drawn: red words and the green picture are both in it.
  const seen = await firstPage(page, pdf.bytes);
  expect(seen.links).toEqual(["https://example.com/pay?a=1"]);
  expect(seen.red).toBeGreaterThan(500);
  expect(seen.green).toBeGreaterThan(20_000);

  expect(await page.evaluate(() => (window as { pwned?: number }).pwned)).toBeUndefined();
  expect(outside).toEqual([]);
});

/** The links on page 1, and how much red and green its picture has. */
async function firstPage(page: Page, bytes: Uint8Array) {
  const { context, ...doc } = await PDFDocument.load(bytes).then((d) => ({ context: d.context, page: d.getPage(0) }));
  const { node } = doc.page;
  const links = (node.lookupMaybe(PDFName.of("Annots"), PDFArray)?.asArray() ?? []).map((ref) =>
    context.lookup(ref, PDFDict).lookup(PDFName.of("A"), PDFDict).lookup(PDFName.of("URI"), PDFString).decodeText(),
  );
  const image = node
    .lookup(PDFName.of("Resources"), PDFDict)
    .lookup(PDFName.of("XObject"), PDFDict)
    .lookup(PDFName.of("P")) as PDFRawStream;
  // A page with a photo or an emoji on it is a JPEG, any other has a palette.
  const space = image.dict.lookup(PDFName.of("ColorSpace"));
  let rgb: Uint8Array;
  if (space instanceof PDFArray) {
    const palette = Buffer.from(space.get(3).toString().replace(/[<>]/g, ""), "hex");
    rgb = Buffer.concat(Array.from(inflateSync(image.contents), (i) => palette.subarray(i * 3, i * 3 + 3)));
  } else {
    rgb = Buffer.from(
      await page.evaluate(async (b64) => {
        const img = new Image();
        img.src = `data:image/jpeg;base64,${b64}`;
        await img.decode();
        const c = document.createElement("canvas");
        c.width = img.width;
        c.height = img.height;
        const g = c.getContext("2d")!;
        g.drawImage(img, 0, 0);
        const { data } = g.getImageData(0, 0, c.width, c.height);
        let out = "";
        for (let i = 0; i < data.length; i += 4) out += String.fromCharCode(data[i], data[i + 1], data[i + 2]);
        return btoa(out);
      }, Buffer.from(image.contents).toString("base64")),
      "base64",
    );
  }
  let red = 0;
  let green = 0;
  for (let i = 0; i < rgb.length; i += 3) {
    if (rgb[i] > 150 && rgb[i + 1] < 80 && rgb[i + 2] < 80) red++;
    if (rgb[i + 1] > 120 && rgb[i] < 60 && rgb[i + 2] < 60) green++;
  }
  return { links, red, green };
}

test("attachments save byte for byte, alone and in a ZIP, and an attached email opens", async ({ page }) => {
  await openFile(page, "/eml-to-pdf/", "Quote.eml", EML);
  await expect(el(page, "files-title")).toHaveText("3 attachments");
  await expect(el(page, "files").locator(".filerow").last()).toContainText("shown in the message");

  const [one] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("button", { name: "Save quote.pdf" }).first().click(),
  ]);
  expect(one.suggestedFilename()).toBe("quote.pdf");
  expect(Buffer.from(await downloadBytes(one)).equals(Buffer.from(PDF))).toBe(true);

  const [all] = await Promise.all([page.waitForEvent("download"), el(page, "zip-btn").click()]);
  expect(all.suggestedFilename()).toBe("Quote-attachments.zip");
  const zip = await JSZip.loadAsync(await downloadBytes(all));
  expect(Object.keys(zip.files).sort()).toEqual(["logo.png", "note.eml", "quote (2).pdf", "quote.pdf"]);
  expect(await zip.file("quote (2).pdf")!.async("string")).toBe("second");

  await page.getByRole("button", { name: "Open note.eml" }).click();
  await expect(el(page, "subject")).toHaveText("Forwarded note");
  await expect(page.frameLocator('[data-el="frame"] iframe').locator("body")).toContainText("says hello");
  expect((await savePdf(page)).name).toBe("note.pdf");
  await el(page, "back-btn").click();
  await expect(el(page, "subject")).toHaveText("Quote — £420 😀");
  await expect(el(page, "back-btn")).toBeHidden();

  await el(page, "again-btn").click();
  await expect(el(page, "browse-btn")).toBeFocused();
});

test("an Outlook MSG opens with its folded HTML, people and attached email", async ({ page }) => {
  await openFile(page, "/msg-to-pdf/", "Lunch.msg", makeMsg(MSG));
  await expect(el(page, "subject")).toHaveText("Lunch – Friday");
  const people = el(page, "people");
  await expect(people).toContainText("Zoë Marchetti <zoe@example.com>");
  await expect(people).toContainText("BccQuiet Person <quiet@example.com>");
  await expect(people).not.toContainText("EXCHANGE");
  const body = page.frameLocator('[data-el="frame"] iframe').locator("body");
  await expect(body).toContainText("Café costs €5 {net}");
  await expect(body).toContainText("Привет");
  await expect(el(page, "files")).toContainText("Only a link to this file was sent");
  await expect(el(page, "zip-btn")).toBeHidden();

  const text = (await extractText((await savePdf(page)).bytes)).join(" ");
  expect(text).toContain("Café costs €5 {net}");
  await page.getByRole("button", { name: "Open Inner email" }).click();
  await expect(page.frameLocator('[data-el="frame"] iframe').locator("body")).toContainText("Text of the inner one.");
});

test("pictures given by file name are shown, missing ones are owned up to, and a long To line scrolls", async ({ page }) => {
  const msg = makeMsg({
    props: [
      [0x001a, 0x1f, "IPM.Note"],
      [0x0037, 0x1f, "Pictures"],
      [0x3fde, 0x03, 65001],
      [0x1013, 0x102, ascii('<p>Hi</p><img src="My%20Logo.PNG" width="50" height="50"><img src="cid:gone@1"><img src="file:///C:/x.png">')],
    ],
    recipients: Array.from({ length: 300 }, (_, i) => person(`Person ${i}`, `p${i}@example.com`, 1)),
    attachments: [[[0x3705, 0x03, 1], [0x3707, 0x1f, "my logo.png"], [0x3701, 0x102, PNG]]],
  });
  await openFile(page, "/msg-to-pdf/", "Pictures.msg", msg);
  const img = page.frameLocator('[data-el="frame"] iframe').locator("img");
  await expect(img).toHaveCount(1);
  expect(await img.evaluate((i: HTMLImageElement) => i.naturalWidth)).toBeGreaterThan(0);
  await expect(el(page, "files")).toContainText("shown in the message");
  await expect(el(page, "notes")).toContainText("2 pictures in the message aren't in this file");
  const people = el(page, "people");
  await expect(people).toContainText("p299@example.com");
  expect((await people.boundingBox())!.height).toBeLessThanOrEqual(240);
  await expect(people).toHaveAttribute("tabindex", "0");
});

test("a winmail.dat gives up its files", async ({ page }) => {
  const dat = makeTnef({
    props: [[0x1009, 0x102, packRtf("{\\rtf1\\ansi\\ansicpg1252 {\\fonttbl{\\f0 Arial;}}See the report\\par Thanks, Zo\\'eb}")]],
    attachments: [
      { title: "REPORT~1.PDF", data: PDF, props: [[0x3707, 0x1f, "Report – final.pdf"], [0x3705, 0x03, 1]] },
      { title: "photo.png", data: PNG },
    ],
  });
  await openFile(page, "/winmail-dat-opener/", "ATT00001.dat", dat);
  await expect(el(page, "subject")).toHaveText("Inside this file");
  await expect(el(page, "files-title")).toHaveText("2 attachments");
  const [d] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("button", { name: "Save Report – final.pdf" }).click(),
  ]);
  expect(Buffer.from(await downloadBytes(d)).equals(Buffer.from(PDF))).toBe(true);
  await expect(page.frameLocator('[data-el="frame"] iframe').locator("body")).toContainText("Thanks, Zoë");
  await expect(el(page, "notes")).toContainText("Outlook Rich Text");
});

test("a long email breaks between lines, and the redaction search finds its addresses", async ({ page }) => {
  const html = Array.from(
    { length: 90 },
    (_, i) => `<p>Paragraph ${i + 1} has enough words in it to run on to a second line of the page, so breaks have something to cut through if they are wrong.</p>`,
  ).join("");
  await openFile(page, "/eml-to-pdf/", "long.eml", makeEml({ html: html + "<p>Ask jane.moss@example.co.uk</p>" }));
  await page.locator("#ew-paper").selectOption("a4");
  const { bytes } = await savePdf(page);
  const pages = await extractText(bytes);
  expect(pages.length).toBeGreaterThan(3);
  const text = pages.join(" ");
  for (let i = 1; i <= 90; i++) expect(text.match(new RegExp(`Paragraph ${i} has`, "g"))).toHaveLength(1);

  await openTool(page, "/redact-pdf/");
  await el(page, "file-input").setInputFiles({ name: "long.pdf", mimeType: "application/pdf", buffer: Buffer.from(bytes) });
  await page.locator('[data-panel="editor"]').waitFor({ state: "visible" });
  await page.locator('[data-find-kind="email"]').setChecked(true);
  await el(page, "find-btn").click();
  await expect(el(page, "find-list")).toContainText("jane.moss@example.co.uk");
  await expect(el(page, "find-list")).toContainText("zoe@example.com");
  await expect(el(page, "find-list").locator("li")).toHaveCount(5);
});

test("problem files get a plain answer", async ({ page }) => {
  const cases: [string, Uint8Array, RegExp][] = [
    ["empty.eml", new Uint8Array(), /empty/],
    ["really.eml", ascii("%PDF-1.7 hello"), /This is a PDF, not an email/],
    ["notes.eml", ascii("Just some notes\n\nwith no headers"), /no email headers/],
    ["all.eml", ascii("From a@b.c Tue Dec 22 10:00:00 2026\nFrom: a@b.c\n\none\n\nFrom d@e.f Tue Dec 22 11:00:00 2026\nFrom: d@e.f\n\ntwo"), /mailbox \(MBOX\)/],
    ["old.msg", makeCompound({ WordDocument: new Uint8Array(5000) }), /isn't an Outlook email/],
    ["cut.msg", makeMsg(MSG).slice(0, 3000), /damaged or incomplete/],
  ];
  await openTool(page, "/eml-to-pdf/");
  for (const [name, bytes, says] of cases) {
    await el(page, "file-input").setInputFiles({ name, mimeType: "", buffer: Buffer.from(bytes) });
    await el(page, "open-btn").click();
    await expect(el(page, "err-message"), name).toHaveText(says);
    await el(page, "retry-btn").click();
  }
});

test("a protected email says where its message is, and an RPMSG alone says it can't be opened", async ({ page }) => {
  const locked = concat(new Uint8Array([0x76, 0xe8, 0x04, 0x60, 0xc4, 0x11, 0xe3, 0x86]), ascii("x".repeat(200)));
  const wrapper = makeEml({
    text: "This message is protected.",
    attachments: [{ name: "message.rpmsg", type: "application/x-microsoft-rpmsg-message", bytes: locked }],
  });
  await openTool(page, "/eml-to-pdf/");
  const input = page.locator('[data-el="file-input"]');
  await input.setInputFiles({ name: "a.eml", mimeType: "message/rfc822", buffer: Buffer.from(wrapper) });
  await page.locator('[data-el="open-btn"]').click();
  await expect(page.locator('[data-el="notes"] li').first()).toContainText("This is a protected email");
  await openTool(page, "/msg-to-pdf/");
  await input.setInputFiles({ name: "message.rpmsg", mimeType: "", buffer: Buffer.from(locked) });
  await page.locator('[data-el="open-btn"]').click();
  await expect(page.locator('[data-el="err-message"]')).toContainText("This is an RPMSG file");
});

test("an Outlook template opens without a sender or a date", async ({ page }) => {
  const oft = makeMsg({
    props: [
      [0x001a, 0x1f, "IPM.Note"],
      [0x0037, 0x1f, "Weekly update"],
      [0x1000, 0x1f, "Hello all, this week we"],
    ],
  });
  await openTool(page, "/msg-to-pdf/");
  await page.locator('[data-el="file-input"]').setInputFiles({
    name: "weekly.oft",
    mimeType: "",
    buffer: Buffer.from(oft),
  });
  await page.locator('[data-el="open-btn"]').click();
  await expect(page.locator('[data-el="subject"]')).toHaveText("Weekly update");
  await expect(page.locator('[data-el="people"] dt')).toHaveCount(0);
  const waiting = page.waitForEvent("download");
  await page.locator('[data-el="pdf-btn"]').click();
  const d = await waiting;
  expect(d.suggestedFilename()).toBe("weekly.pdf");
  expect((await extractText(await downloadBytes(d))).join(" ")).toContain("Hello all");
});

test.describe("readers", () => {
  const read = async (b: Uint8Array) => (await openEmail(b)).email;
  const eml = (s: string) => read(ascii(s.replace(/\n/g, "\r\n")));

  test("8-bit Outlook strings use the message's code page", async () => {
    const e = await read(
      makeMsg({ props: [[0x001a, 0x1f, "IPM.Note"], [0x3ffd, 0x03, 1251], [0x0037, 0x1e, "\xcf\xf0\xe8\xe2\xe5\xf2"], [0x1000, 0x1e, "\xe4\xe0"]] }),
    );
    expect([e.subject, e.text]).toEqual(["Привет", "да"]);
    expect(decodeText(Uint8Array.of(0x82, 0xa0), 932)).toBe("あ");
  });

  test("8-bit strings with no code page use the sender's language, not the web one", async () => {
    // As in real files: German text, with 0x3fde saying the HTML was UTF-8.
    const old = (locale: number, web: number, more: Prop[]) =>
      read(makeMsg({ props: [[0x001a, 0x1f, "IPM.Note"], [0x3fde, 0x03, web], [0x3ff1, 0x03, locale], ...more] }));
    const german = await old(1031, 65001, [
      [0x0037, 0x1e, "Gr\xfc\xdfe"],
      [0x1000, 0x1e, "sch\xf6n"],
      [0x1013, 0x1e, "<p>sch\xc3\xb6n</p>"],
    ]);
    expect([german.subject, german.text, german.html]).toEqual(["Grüße", "schön", "<p>schön</p>"]);
    expect((await old(1049, 65001, [[0x0037, 0x1e, "\xcf\xf0\xe8\xe2\xe5\xf2"]])).subject).toBe("Привет");
    // Only the name has an accent.
    const name = await old(1033, 65001, [[0x0037, 0x1e, "Hello"], [0x0c1a, 0x1e, "Zo\xeb"]]);
    expect(name.from[0].name).toBe("Zoë");
    // Written as UTF-8 by another program.
    expect((await old(1031, 65001, [[0x0037, 0x1e, "Gr\xc3\xbc\xc3\x9fe"]])).subject).toBe("Grüße");
    // English is what people leave alone, so the web code page is the better clue.
    expect((await old(1033, 1251, [[0x0037, 0x1e, "\xcf\xf0\xe8\xe2\xe5\xf2"]])).subject).toBe("Привет");
  });

  test("only emails that had formatting are said to have lost it", async () => {
    const as = async (mark: string, kind = "IPM.Note") =>
      (await read(makeMsg({ props: [[0x001a, 0x1f, kind], [0x1009, 0x102, packRtf(`{\\rtf1\\ansi${mark} Just words\\par}`)]] }))).notes;
    expect(await as("\\fromtext")).toEqual([]);
    expect((await as("")).join()).toContain("Outlook Rich Text");
    const note = await as("", "IPM.StickyNote");
    expect(note).toHaveLength(1);
    expect(note[0]).toContain("not an email");
  });

  test("compressed RTF comes back as it was", () => {
    const back = unpackRtf(packRtf(FOLDED));
    expect(Buffer.from(back).toString("latin1")).toBe(FOLDED);
    expect(unfoldRtf(back).html).toContain('<p class="a">Café costs €5 {net}</p>');
    expect(unfoldRtf(back).html).not.toContain('href="x"');
  });

  test("a winmail.dat keeps an attached email, and steps over named properties", async () => {
    const inner = makeTnef({ props: [[0x0037, 0x1f, "Inside"], [0x1000, 0x1f, "inner words"]] });
    const e = await read(
      makeTnef({
        props: [[0x8005, 0x1f, "named"], [0x0037, 0x1f, "Outer"]],
        recipients: [person("Tom", "tom@example.org", 1)],
        attachments: [{ title: "Inside", props: [[0x3705, 0x03, 5], [0x3701, 0x0d, concat(new Uint8Array(16), inner)]] }],
      }),
    );
    expect(e.subject).toBe("Outer");
    expect(e.to).toEqual([{ name: "Tom", email: "tom@example.org" }]);
    expect(e.attachments[0].message?.text).toBe("inner words");
    expect(e.notes).toEqual([]);
  });

  test("a damaged winmail.dat says so and keeps what it can", async () => {
    const dat = makeTnef({ props: [[0x1000, 0x1f, "words"]], attachments: [{ title: "a.pdf", data: PDF }, { title: "b.png", data: PNG }] });
    const e = await read(dat.slice(0, dat.length - 40));
    expect(e.attachments[0].bytes).toHaveLength(PDF.length);
    expect(e.notes.join()).toContain("damaged");
  });

  test("a winmail.dat inside an email is unpacked", async () => {
    const dat = makeTnef({ props: [], attachments: [{ title: "real.pdf", data: PDF }] });
    const e = await read(makeEml({ text: "hi", attachments: [{ name: "winmail.dat", type: "application/ms-tnef", bytes: dat }] }));
    expect(e.attachments.map((a) => a.name)).toEqual(["real.pdf"]);
    expect(e.notes.join()).toContain("has been unpacked");
  });

  test("signed emails open and encrypted ones are named as such", async () => {
    const signed =
      'From: a@example.com\nSubject: Signed\nMIME-Version: 1.0\nContent-Type: multipart/signed; protocol="application/pkcs7-signature"; boundary="s"\n\n--s\nContent-Type: text/plain\n\nsigned words\n--s\nContent-Type: application/pkcs7-signature; name="smime.p7s"\nContent-Transfer-Encoding: base64\n\nAAAA\n--s--\n';
    expect((await eml(signed)).text).toContain("signed words");
    const wrapped = await read(
      makeMsg({
        props: [[0x001a, 0x1f, "IPM.Note.SMIME.MultipartSigned"], [0x0037, 0x1f, "Signed"]],
        attachments: [[[0x3705, 0x03, 1], [0x3707, 0x1f, "smime.p7m"], [0x3701, 0x102, ascii(signed.replace(/\n/g, "\r\n").replace(/^From.*\r\nSubject.*\r\n/, ""))]]],
      }),
    );
    expect(wrapped.text).toContain("signed words");
    const secret = await eml(
      'From: a@example.com\nContent-Type: application/pkcs7-mime; smime-type=enveloped-data; name="smime.p7m"\nContent-Transfer-Encoding: base64\n\nMIAG\n',
    );
    expect(secret.notes.join()).toContain("encrypted");
  });

  test("an Apple Mail .emlx is read without its wrapping", async () => {
    const mail = "From: a@example.com\nSubject: From a Mac\n\nbody\n";
    const e = await read(ascii(`${mail.length}\n${mail}<?xml version="1.0"?><plist></plist>`));
    expect([e.subject, e.text.trim()]).toEqual(["From a Mac", "body"]);
  });

  test("a file built to loop is refused, not followed for ever", async () => {
    const b = makeMsg(MSG);
    const v = new DataView(b.buffer);
    // Point the directory's first sector at itself.
    const dir = v.getUint32(48, true);
    const fat = v.getUint32(76, true);
    v.setUint32(512 + fat * 512 + dir * 4, dir, true);
    await expect(read(b)).rejects.toThrow(/damaged/);
  });

  test("file names can't hide what they are", () => {
    expect(safeName("invoice\u202egpj.exe", "x")).toBe("invoicegpj.exe");
    expect(safeName("../../etc/passwd", "x")).toBe("_.._etc_passwd");
    expect(safeName("...", "email")).toBe("email");
  });
});

test("the next step appears once a PDF is saved, and goes with the email it was about", async ({ page }) => {
  await openFile(page, "/eml-to-pdf/", "plain.eml", makeEml({ text: "No files here." }));
  await expect(el(page, "next")).toBeHidden();
  await savePdf(page);
  await expect(el(page, "status")).toHaveText(/^Download started: plain\.pdf · 1 page, [\d.]+ KB\.$/);
  await expect(el(page, "next")).toBeVisible();
  await el(page, "again-btn").click();
  await el(page, "file-input").setInputFiles({ name: "b.eml", mimeType: "", buffer: Buffer.from(EML) });
  await el(page, "open-btn").click();
  await expect(el(page, "subject")).toBeVisible();
  await expect(el(page, "next")).toBeHidden();
  await expect(el(page, "status")).toHaveText("");
});

test("ZIP names stay apart when they differ only in case or already have a number", async ({ page }) => {
  const names = ["a.txt", "A.TXT", "a (2).txt", "a.txt"];
  await openFile(
    page,
    "/eml-to-pdf/",
    "x.eml",
    makeEml({
      text: "Hi",
      attachments: names.map((name, i) => ({ name, type: "text/plain", bytes: ascii(`file ${i}`) })),
    }),
  );
  const [all] = await Promise.all([page.waitForEvent("download"), el(page, "zip-btn").click()]);
  const zip = await JSZip.loadAsync(await downloadBytes(all));
  const got = Object.keys(zip.files);
  expect(got).toHaveLength(names.length);
  expect(new Set(got.map((n) => n.toLowerCase())).size).toBe(names.length);
  await expect(el(page, "files-title")).toHaveText("4 attachments");
});

test("a PDF writer that doesn't download isn't blamed on the size of the email", async ({ page }) => {
  await openFile(page, "/eml-to-pdf/", "Quote.eml", EML);
  await expect(el(page, "subject")).toBeVisible();
  await page.route(/^https?:/, (r) => r.abort());
  await el(page, "pdf-btn").click();
  await expect(el(page, "status")).toContainText("Your file is fine");
  await expect(el(page, "next")).toBeHidden();
});
