// /exif-viewer/ and the metadata report on /remove-exif/, which share
// src/lib/photoMetadata.ts.
//
// The failure that matters most is a false "nothing found": someone posts a
// photo on the strength of it. So the damaged-file tests count as much as the
// ones that check values appear.

import { expect, test, type Page } from "@playwright/test";
import { deflateSync } from "node:zlib";
import { downloadBytes, openTool } from "./helpers";
import {
  FULL,
  clearWebp,
  exifBlock,
  heif,
  iptc,
  jpeg,
  plainJpeg,
  plainPng,
  plainTiff,
  png,
  pngChunk,
  pngXmp,
  ratio,
  raw,
  short,
  str,
  userComment,
  webp,
  xmp,
} from "./photo-fixtures";

const el = (page: Page, name: string) => page.locator(`[data-el="${name}"]`);

async function inspect(page: Page, name: string, buffer: Buffer) {
  await el(page, "file-input").setInputFiles({ name, mimeType: "", buffer });
  await el(page, "show-btn").click();
}
/** The value shown next to a label, closed groups included. */
const value = (page: Page, label: string) =>
  page.locator(`[data-el="groups"] dl > div`).filter({ has: page.locator("dt", { hasText: new RegExp(`^${label.replace(/[()]/g, "\\$&")}$`) }) }).locator("dd");

const full = exifBlock(FULL);
const LONG_BRANDS = "heicmif1MiHBMiHEMiPrmiafMiHBheictmapheixhevcmsf1heic";

const formats: [string, () => Promise<Buffer> | Buffer][] = [
  ["photo.jpg", () => jpeg({ exif: full })],
  ["photo.png", () => png(pngChunk("eXIf", full))],
  ["photo.webp", () => webp({ exif: full })],
  ["photo.heic", () => heif({ exif: full })],
  ["new-phone.heic", () => heif({ exif: full }, LONG_BRANDS)],
  ["photo.avif", () => heif({ exif: full }, "avifmif1miaf")],
  ["photo.tiff", () => full],
];

for (const [name, make] of formats) {
  test(`every planted value is shown: ${name}`, async ({ page }) => {
    await openTool(page, "/exif-viewer/");
    await inspect(page, name, await make());
    await expect(el(page, "title")).toHaveText("This photo contains a location");
    await expect(el(page, "coords")).toHaveText("51.500000, -0.125000");
    await expect(el(page, "dms")).toHaveText("51°30′0″N 0°7′30″W");
    for (const [label, want] of Object.entries({
      Altitude: "35 m above sea level",
      "Date taken": "30 November 2026, 23:08:07 (UTC+02:00)",
      "Last modified": "1 December 2026, 10:11:12",
      "GPS time": "30 November 2026, 21:08:07 UTC",
      "Camera brand": "TestCam",
      "Camera model": "Model Zed",
      "Camera serial number": "SERIAL-12345",
      Lens: "Lens 26mm",
      Author: "Zoë Planted",
      Description: "Planted caption",
      Software: "EditorSoft 1.2",
      Exposure: "1/125 s",
      Aperture: "f/1.8",
      ISO: "200",
      "Focal length": "26 mm",
    })) {
      await expect(value(page, label), label).toHaveText(want);
    }
    await expect(el(page, "note")).toBeHidden();
  });
}

test.describe("far from UTC", () => {
  test.use({ timezoneId: "Pacific/Auckland" });
  test("dates are shown as written, whatever the reader's time zone", async ({ page }) => {
    await openTool(page, "/exif-viewer/");
    await inspect(page, "a.jpg", await jpeg({ exif: full }));
    await expect(value(page, "Date taken")).toHaveText("30 November 2026, 23:08:07 (UTC+02:00)");
  });
});

for (const [name, make] of [
  ["clean.jpg", plainJpeg],
  ["clean.png", plainPng],
  ["clean.webp", clearWebp],
  ["clean.tiff", plainTiff],
  ["clean.heic", async () => heif({})],
] as [string, () => Promise<Buffer>][]) {
  test(`a photo with nothing in it says so: ${name}`, async ({ page }) => {
    await openTool(page, "/exif-viewer/");
    await inspect(page, name, await make());
    await expect(el(page, "title")).toHaveText("No metadata found");
    await expect(el(page, "position")).toBeHidden();
    await expect(el(page, "remove")).toBeHidden();
  });
}

const cut = (b: Buffer, n: number) => b.subarray(0, n);
const damaged: [string, () => Promise<Buffer> | Buffer][] = [
  ["cut off early in the EXIF block.jpg", async () => cut(await jpeg({ exif: full }), 50)],
  ["cut off after the header.jpg", async () => cut(await plainJpeg(), 20)],
  ["garbled EXIF.jpg", () => jpeg({ exif: Buffer.concat([full.subarray(0, 8), Buffer.alloc(60, 255)]) })],
  ["broken XMP.jpg", () => jpeg({ xmp: "<rdf:RDF><oops></rdf:RDF>" })],
  ["cut off.png", async () => cut(await plainPng(), 60)],
  ["cut off.webp", async () => cut(await webp({ exif: full }), 80)],
  ["cut off.heic", () => cut(heif({ exif: full }), 180)],
  ["cut off.tiff", () => cut(full, 40)],
];
for (const [name, make] of damaged) {
  test(`damage is never reported as "nothing found": ${name}`, async ({ page }) => {
    await openTool(page, "/exif-viewer/");
    await inspect(page, name, await make());
    await expect(el(page, "err-title")).toHaveText("We couldn't read this photo");
    await expect(page.locator('[data-panel="done"]')).toBeHidden();
  });
}

test("a partly damaged photo shows what it has, and says it may be incomplete", async ({ page }) => {
  await openTool(page, "/exif-viewer/");
  await inspect(page, "cut.jpg", cut(await jpeg({ exif: full }), 330));
  await expect(value(page, "Camera brand")).toHaveText("TestCam");
  await expect(el(page, "note")).toContainText("this list may be incomplete");
  await el(page, "another-btn").click();
  const b = await png(pngChunk("eXIf", full));
  await inspect(page, "half.png", cut(b, b.length - 20));
  await expect(el(page, "title")).toHaveText("This photo contains a location");
  await expect(el(page, "note")).toContainText("this list may be incomplete");
});

test("XMP: agreement is merged, disagreement is shown, names and history are listed", async ({ page }) => {
  await openTool(page, "/exif-viewer/");
  const x = xmp(
    `tiff:Make="TestCam" tiff:Model="Another Model" xmp:ModifyDate="2026-12-01T10:11:12" photoshop:City="Plantville"`,
    `<dc:creator><rdf:Seq><rdf:li>Zoë Planted</rdf:li></rdf:Seq></dc:creator>` +
      `<dc:subject><rdf:Bag><rdf:li>red</rdf:li><rdf:li>square &amp; flat</rdf:li></rdf:Bag></dc:subject>` +
      `<xmpMM:History><rdf:Seq><rdf:li stEvt:action="saved" stEvt:softwareAgent="PaintTool 9" stEvt:when="2026-12-01T10:11:12Z"/></rdf:Seq></xmpMM:History>` +
      `<mwg-rs:Regions rdf:parseType="Resource"><mwg-rs:RegionList><rdf:Bag><rdf:li rdf:parseType="Resource"><mwg-rs:Name>Planted Person</mwg-rs:Name></rdf:li></rdf:Bag></mwg-rs:RegionList></mwg-rs:Regions>`,
  );
  await inspect(page, "a.jpg", await jpeg({ exif: full, xmp: x }));
  await expect(value(page, "Camera brand")).toHaveText("TestCam");
  await expect(value(page, "Camera brand (XMP)")).toHaveCount(0);
  await expect(value(page, "Last modified (XMP)")).toHaveCount(0);
  await expect(value(page, "Author (XMP)")).toHaveCount(0);
  await expect(value(page, "Camera model (XMP)")).toHaveText("Another Model");
  await expect(value(page, "Keywords")).toHaveText("red, square & flat");
  await expect(value(page, "City")).toHaveText("Plantville");
  await expect(value(page, "Person tagged")).toHaveText("Planted Person");
  await expect(value(page, "Editing history")).toHaveText("Saved, PaintTool 9, 1 December 2026, 10:11:12 UTC");
});

for (const [name, make] of [
  ["jpg", (x: string) => jpeg({ xmp: x })],
  ["png", (x: string) => png(pngXmp(x))],
  ["webp", (x: string) => webp({ xmp: x })],
  ["heic", async (x: string) => heif({ xmp: x }, LONG_BRANDS)],
] as [string, (x: string) => Promise<Buffer>][]) {
  test(`a location stored only as XMP is still found: ${name}`, async ({ page }) => {
    await openTool(page, "/exif-viewer/");
    await inspect(page, `a.${name}`, await make(xmp(`exif:GPSLatitude="33,51.5S" exif:GPSLongitude="151,12,30E"`)));
    await expect(el(page, "title")).toHaveText("This photo contains a location");
    await expect(el(page, "coords")).toHaveText("-33.858333, 151.208333");
    // The position is its own thing, not a row in the list. It still counts.
    await expect(el(page, "remove")).toBeVisible();
    await expect(el(page, "download-btn")).toBeVisible();
  });
}

test("IPTC, comments, and data that can't be decoded are all mentioned", async ({ page }) => {
  await openTool(page, "/exif-viewer/");
  const exif = exifBlock({
    exif: { 0x927c: raw(Buffer.from("private maker data")), 0x9286: userComment("planted café note") },
  });
  const photo = await jpeg({
    exif,
    iptc: iptc({ 80: "Agency Writer", 90: "Plantville", 120: "IPTC caption" }),
    extra: [
      [0xfe, Buffer.from("planted JPEG comment")],
      [0xeb, Buffer.from("JP\0\0\0\0\0\0jumbjumdc2pa", "latin1")],
    ],
  });
  await inspect(page, "a.jpg", photo);
  await expect(el(page, "title")).toHaveText("This photo names a place");
  await expect(value(page, "Author")).toHaveText("Agency Writer");
  await expect(value(page, "Description")).toHaveText("IPTC caption");
  await expect(value(page, "Comment")).toHaveText("planted JPEG comment");
  await expect(value(page, "Comment (EXIF)")).toHaveText("planted café note");
  await expect(el(page, "note")).toContainText("Content Credentials");
  await expect(el(page, "note")).toContainText("camera maker's private notes");
});

test("PNG text, packed or not, including AI prompts", async ({ page }) => {
  await openTool(page, "/exif-viewer/");
  const packed = Buffer.concat([Buffer.from("Comment\0\0"), deflateSync(Buffer.from("planted packed note"))]);
  await inspect(
    page,
    "a.png",
    await png(pngChunk("tEXt", Buffer.from("parameters\0a planted prompt\nSteps: 20")), pngChunk("zTXt", packed)),
  );
  await expect(value(page, "parameters")).toHaveText("a planted prompt\nSteps: 20");
  await expect(value(page, "Comment")).toHaveText("planted packed note");
});

test("an empty GPS block is not a location", async ({ page }) => {
  await openTool(page, "/exif-viewer/");
  const gps = { 1: str("N"), 2: ratio([0, 0], [0, 0], [0, 0]), 3: str("E"), 4: ratio([0, 0], [0, 0], [0, 0]) };
  await inspect(page, "a.jpg", await jpeg({ exif: exifBlock({ ifd0: { 0x10f: str("TestCam") }, gps }) }));
  await expect(el(page, "title")).toHaveText("1 detail found in this photo");
  await expect(el(page, "position")).toBeHidden();
});

test("a location written in an unusual way is never dropped", async ({ page }) => {
  await openTool(page, "/exif-viewer/");
  await inspect(page, "plain.jpg", await jpeg({ xmp: xmp(`exif:GPSLatitude="-33.5" exif:GPSLongitude="151.25"`) }));
  await expect(el(page, "coords")).toHaveText("-33.500000, 151.250000");
  await el(page, "another-btn").click();
  await inspect(page, "odd.jpg", await jpeg({ xmp: xmp(`exif:GPSLatitude="33 deg 51 S"`) }));
  await expect(el(page, "title")).toHaveText("This photo contains a location");
  await expect(value(page, "GPS position, as written")).toHaveText("33 deg 51 S");
  await el(page, "another-btn").click();
  const half = exifBlock({ gps: { 1: str("N"), 2: ratio([51, 1], [30, 1], [0, 1]) } });
  await inspect(page, "half.jpg", await jpeg({ exif: half }));
  await expect(value(page, "GPS position, as written")).toHaveText("51, 30, 0 N");
});

test("values from the file are shown as text, never run", async ({ page }) => {
  await openTool(page, "/exif-viewer/");
  let ran = false;
  page.on("dialog", (d) => {
    ran = true;
    void d.dismiss();
  });
  const bad = `<img src=x onerror=alert(1)>`;
  await inspect(
    page,
    `${bad.replace("/", "")}.jpg`,
    await jpeg({ exif: exifBlock({ ifd0: { 0x10f: str(bad) } }), xmp: xmp(`photoshop:Headline="&lt;script&gt;alert(1)&lt;/script&gt;"`) }),
  );
  await expect(value(page, "Camera brand")).toHaveText(bad);
  await expect(value(page, "Headline")).toHaveText("<script>alert(1)</script>");
  expect(await page.locator('[data-el="report"] img[src="x"]').count()).toBe(0);
  expect(ran).toBe(false);
});

test("the stored preview is shown, and the text download holds everything", async ({ page }) => {
  await openTool(page, "/exif-viewer/");
  await inspect(page, "beach.day.jpg", await jpeg({ exif: exifBlock({ ...FULL, thumbnail: await plainJpeg() }) }));
  await expect(el(page, "preview")).toBeVisible();
  await expect
    .poll(() => el(page, "preview-img").evaluate((i: HTMLImageElement) => i.naturalWidth))
    .toBe(64);
  const [dl] = await Promise.all([page.waitForEvent("download"), el(page, "download-btn").click()]);
  expect(dl.suggestedFilename()).toBe("beach.day-metadata.txt");
  const txt = Buffer.from(await downloadBytes(dl)).toString("utf8");
  for (const want of ["51.500000, -0.125000", "SERIAL-12345", "Zoë Planted", "1/125 s", "small preview picture"]) {
    expect(txt).toContain(want);
  }
});

test("nothing is fetched until a photo is read, and nothing leaves the site", async ({ page, baseURL }) => {
  const urls: string[] = [];
  page.on("request", (r) => urls.push(r.url()));
  await openTool(page, "/exif-viewer/");
  await page.waitForLoadState("networkidle");
  const before = urls.length;
  await inspect(page, "a.jpg", await jpeg({ exif: full }));
  await expect(el(page, "title")).toBeVisible();
  const later = urls.slice(before).filter((u) => !u.startsWith("blob:"));
  // The reader and exifr arrive now, so neither was part of the page load.
  expect(later.filter((u) => u.endsWith(".js")).length).toBeGreaterThanOrEqual(2);
  for (const u of urls.filter((x) => !x.startsWith("blob:") && !x.startsWith("data:"))) {
    expect(u.startsWith(baseURL!), u).toBe(true);
    expect(u).not.toContain("51.5");
  }
});

test("wrong files get a plain answer, and the next photo replaces the last", async ({ page }) => {
  await openTool(page, "/exif-viewer/");
  await el(page, "file-input").setInputFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("hi") });
  await expect(el(page, "err-title")).toHaveText("We can't open that kind of file");
  await el(page, "retry-btn").click();
  await inspect(page, "renamed.jpg", Buffer.from("%PDF-1.7 not a photo at all"));
  await expect(el(page, "err-message")).toContainText("the contents aren't");
  await el(page, "retry-btn").click();
  await inspect(page, "a.jpg", await jpeg({ exif: full }));
  await expect(value(page, "Camera brand")).toHaveText("TestCam");
  await el(page, "another-btn").click();
  await expect(el(page, "browse-btn")).toBeFocused();
  await inspect(page, "b.jpg", await plainJpeg());
  await expect(el(page, "title")).toHaveText("No metadata found");
  await expect(el(page, "groups")).not.toContainText("TestCam");
  await expect(el(page, "coords")).toBeHidden();
});

test("works from the keyboard, and fits a phone", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await openTool(page, "/exif-viewer/");
  await el(page, "browse-btn").focus();
  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), page.keyboard.press("Enter")]);
  await chooser.setFiles({ name: `${"long-name-".repeat(12)}.jpg`, mimeType: "image/jpeg", buffer: await jpeg({ exif: exifBlock({ ...FULL, ifd0: { ...FULL.ifd0, 0x10e: str("x".repeat(300)) } }) }) });
  await expect(el(page, "show-btn")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(el(page, "title")).toBeFocused();
  const over = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  expect(over).toBeLessThanOrEqual(0);
});

// ---- Cases a review found being missed or shown wrongly ---------------------

const DEGREES = { lat: ratio([51, 1], [30, 1], [0, 1]), lon: ratio([0, 1], [7, 1], [30, 1]) };

test("a picture stored after the main one is read too", async ({ page }) => {
  await openTool(page, "/exif-viewer/");
  await inspect(page, "a.jpg", Buffer.concat([await plainJpeg(), await jpeg({ exif: full })]));
  await expect(el(page, "coords")).toHaveText("51.500000, -0.125000");
});

test("a JPEG cut in half is not called clean", async ({ page }) => {
  await openTool(page, "/exif-viewer/");
  const b = await plainJpeg();
  await inspect(page, "a.jpg", cut(b, b.length - 30));
  await expect(el(page, "err-title")).toHaveText("We couldn't read this photo");
});

test("one unreadable tag doesn't hide the rest, and is owned up to", async ({ page }) => {
  await openTool(page, "/exif-viewer/");
  const exif = exifBlock({ ...FULL, ifd0: { ...FULL.ifd0, 0x100: [99, 1, Buffer.alloc(4)] } });
  await inspect(page, "a.jpg", await jpeg({ exif }));
  await expect(el(page, "coords")).toHaveText("51.500000, -0.125000");
  await expect(value(page, "Camera brand")).toHaveText("TestCam");
  await expect(el(page, "note")).toContainText("this list may be incomplete");
});

test("EXIF 3 text and older Latin-1 text are both readable", async ({ page }) => {
  await openTool(page, "/exif-viewer/");
  const utf8 = Buffer.from("Zoë Trois\0");
  const old = Buffer.from("Zoë Vieux\0", "latin1");
  const ifd0 = { 0x13b: [129, utf8.length, utf8], 0x10e: [2, old.length, old] } as typeof FULL.ifd0;
  await inspect(page, "a.jpg", await jpeg({ exif: exifBlock({ ifd0 }) }));
  await expect(value(page, "Author")).toHaveText("Zoë Trois");
  await expect(value(page, "Description")).toHaveText("Zoë Vieux");
});

test("a position that doesn't say north or south isn't guessed", async ({ page }) => {
  await openTool(page, "/exif-viewer/");
  await inspect(page, "a.jpg", await jpeg({ exif: exifBlock({ gps: { 2: DEGREES.lat, 4: DEGREES.lon } }) }));
  await expect(el(page, "title")).toHaveText("This photo contains a location");
  await expect(el(page, "position")).toBeHidden();
  await expect(value(page, "GPS position, as written")).toHaveText("51, 30, 0; 0, 7, 30");
});

test("XMP directions, depths and drone spellings are followed", async ({ page }) => {
  await openTool(page, "/exif-viewer/");
  const south =
    `exif:GPSLatitude="33.86" exif:GPSLatitudeRef="S" exif:GPSLongitude="151.2" exif:GPSLongitudeRef="E" ` +
    `exif:GPSAltitude="400/1" exif:GPSAltitudeRef="1"`;
  await inspect(page, "a.jpg", await jpeg({ xmp: xmp(south) }));
  await expect(el(page, "coords")).toHaveText("-33.860000, 151.200000");
  await expect(value(page, "Altitude")).toHaveText("400 m below sea level");
  await el(page, "another-btn").click();
  const dji = `xmlns:drone-dji="http://www.dji.com/drone-dji/1.0/" drone-dji:GpsLatitude="51.5" drone-dji:GpsLongtitude="-0.125"`;
  await inspect(page, "b.jpg", await jpeg({ xmp: xmp(dji) }));
  await expect(el(page, "coords")).toHaveText("51.500000, -0.125000");
});

test("two different positions are both shown", async ({ page }) => {
  await openTool(page, "/exif-viewer/");
  await inspect(page, "a.jpg", await jpeg({ exif: full, xmp: xmp(`exif:GPSLatitude="48,51.5N" exif:GPSLongitude="2,21E"`) }));
  await expect(el(page, "coords")).toHaveText("51.500000, -0.125000");
  await expect(value(page, "Another position")).toHaveText("48.858333, 2.350000");
});

test("a TIFF's later pages count", async ({ page }) => {
  await openTool(page, "/exif-viewer/");
  // Point the first page's "next" link at a second directory, added at the end.
  const first = exifBlock({ ifd0: { 0x100: short(64) } });
  const second = exifBlock({ ifd0: { 0x13b: str("Pg2") } });
  const count = second.readUInt16BE(8);
  const b = Buffer.concat([first, second.subarray(8, 10 + count * 12), Buffer.alloc(4)]);
  // "Pg2" fits inside its entry. The EXIF pointer would lead nowhere: blank it.
  for (let i = 0; i < count; i++) {
    const p = first.length + 2 + i * 12;
    if (b.readUInt16BE(p) === 0x8769) b.writeUInt32BE(10 + first.readUInt16BE(8) * 12 + 4, p + 8);
  }
  b.writeUInt32BE(first.length, 10 + first.readUInt16BE(8) * 12);
  await inspect(page, "a.tiff", b);
  await expect(value(page, "Author")).toHaveText("Pg2");
});

test("thousands of editing settings don't push out a city", async ({ page }) => {
  await openTool(page, "/exif-viewer/");
  const many = Array.from({ length: 900 }, (_, i) => `crs:Slider${i}="${i}"`).join(" ");
  const x = xmp(`xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/" ${many}`, "<photoshop:City>Plantville</photoshop:City>");
  await inspect(page, "a.png", await png(pngXmp(x)));
  await expect(value(page, "City")).toHaveText("Plantville");
  await expect(el(page, "note")).toContainText("more editing settings");
});

test("files built to hang the page don't", async ({ page }) => {
  await openTool(page, "/exif-viewer/");
  await inspect(page, "a.png", await png(pngXmp("<?xpacket ".repeat(150_000))));
  await expect(el(page, "err-title")).toBeVisible({ timeout: 5000 });
  await el(page, "retry-btn").click();
  // 65,535 pieces of no size, for each of 2,000 items.
  const b = heif({ exif: full });
  const at = b.indexOf("iloc") + 4;
  const bomb = Buffer.concat([
    Buffer.from([1, 0, 0, 0, 0, 0, 2000 >> 8, 2000 & 255]),
    ...Array.from({ length: 2000 }, () => Buffer.from([0, 7, 0, 0, 0, 0, 255, 255])),
  ]);
  const ilocAt = at - 8;
  const grown = Buffer.concat([b.subarray(0, at), bomb, b.subarray(ilocAt + b.readUInt32BE(ilocAt))]);
  const extra = bomb.length + 8 - b.readUInt32BE(ilocAt);
  grown.writeUInt32BE(bomb.length + 8, ilocAt);
  const metaAt = grown.indexOf("meta") - 4;
  grown.writeUInt32BE(grown.readUInt32BE(metaAt) + extra, metaAt);
  await inspect(page, "a.heic", grown);
  await expect(el(page, "err-title")).toBeVisible({ timeout: 5000 });
});

// ---- /remove-exif/ ----------------------------------------------------------

async function strip(page: Page, name: string, buffer: Buffer) {
  await openTool(page, "/remove-exif/");
  await page.locator("#file-input").setInputFiles({ name, mimeType: "", buffer });
  await page.locator("#convert-btn").click();
  await expect(page.locator("#state-done")).toBeVisible();
  const [dl] = await Promise.all([page.waitForEvent("download"), page.locator("#download-all-btn").click()]);
  return { name: dl.suggestedFilename(), bytes: Buffer.from(await downloadBytes(dl)), panel: page.locator(".meta-panel") };
}

for (const [name, make] of formats.slice(0, 3)) {
  test(`/remove-exif/ lists what it found and takes it out: ${name}`, async ({ page }) => {
    const { bytes, panel } = await strip(page, name, await make());
    await panel.locator("summary").click();
    for (const want of ["51.500000, -0.125000", "SERIAL-12345", "Zoë Planted", "1 December 2026"]) {
      await expect(panel).toContainText(want);
    }
    for (const gone of ["SERIAL-12345", "TestCam", "Planted caption", "EditorSoft"]) {
      expect(bytes.includes(gone), gone).toBe(false);
    }
  });
}

test("/remove-exif/ keeps a WebP's transparency", async ({ page }) => {
  const { name, bytes } = await strip(page, "sticker.webp", await webp({ exif: full }));
  // Safari can't write WebP, so it gets a PNG. Never a JPG, which has no alpha.
  const isWebp = bytes.toString("latin1", 8, 12) === "WEBP";
  expect(name).toBe(isWebp ? "sticker-clean.webp" : "sticker-clean.png");
  const alpha = await page.evaluate(async (b64) => {
    const bin = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const bmp = await createImageBitmap(new Blob([bin]));
    const c = document.createElement("canvas");
    c.width = bmp.width;
    c.height = bmp.height;
    const ctx = c.getContext("2d")!;
    ctx.drawImage(bmp, 0, 0);
    return ctx.getImageData(5, 5, 1, 1).data[3];
  }, bytes.toString("base64"));
  expect(alpha).toBe(0);
});

test("/remove-exif/ tells an empty photo from one it couldn't read", async ({ page }) => {
  const clean = await strip(page, "clean.jpg", await plainJpeg());
  await clean.panel.locator("summary").click();
  await expect(clean.panel).toContainText("No metadata found in this file.");

  const garbled = await jpeg({ exif: Buffer.concat([full.subarray(0, 8), Buffer.alloc(60, 255)]) });
  const bad = await strip(page, "bad.jpg", garbled);
  await bad.panel.locator("summary").click();
  await expect(bad.panel).toContainText("We couldn't read this photo's metadata");
  await expect(bad.panel).not.toContainText("No metadata found");
});
