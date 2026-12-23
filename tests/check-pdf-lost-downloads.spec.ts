// /check-pdf-redaction/ when a download is lost after the page has loaded.
//
// pdf.js fetches character maps, symbol fonts, picture decoders and colour
// profiles as a page needs them, and carries on quietly without the ones it
// can't get. The text or picture that needed one just isn't there, which to a
// checker looks the same as a page with nothing hidden on it. So a lost
// download has to end the check, and never in a clean result.

import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test, type Browser, type Page } from "@playwright/test";
import type { PDFDocument, PDFFont, PDFPage } from "pdf-lib";
import sharp from "sharp";
import { openTool } from "./helpers";

const PATH = "/check-pdf-redaction/";
const TITLE = "Part of this tool didn't load";

// ---- Files ----

type Lib = typeof import("pdf-lib");

/** Draw `text` in a Japanese font that isn't in the file, which needs a CMap. */
function japanese(lib: Lib, doc: PDFDocument, page: PDFPage, text: string, x: number, y: number) {
  const { context: ctx } = doc;
  const descriptor = ctx.register(
    ctx.obj({
      Type: "FontDescriptor", FontName: "KozMinPro-Regular", Flags: 4, FontBBox: [-195, -272, 1110, 1075],
      ItalicAngle: 0, Ascent: 880, Descent: -120, CapHeight: 740, StemV: 80,
    }),
  );
  const cid = ctx.register(
    ctx.obj({
      Type: "Font", Subtype: "CIDFontType0", BaseFont: "KozMinPro-Regular", FontDescriptor: descriptor, DW: 1000,
      CIDSystemInfo: { Registry: lib.PDFString.of("Adobe"), Ordering: lib.PDFString.of("Japan1"), Supplement: 4 },
    }),
  );
  const font = ctx.register(
    ctx.obj({
      Type: "Font", Subtype: "Type0", BaseFont: "KozMinPro-Regular-UniJIS-UCS2-H", Encoding: "UniJIS-UCS2-H",
      DescendantFonts: [cid],
    }),
  );
  page.node.setFontDictionary(lib.PDFName.of("FJ"), font);
  const hex = [...text].map((c) => c.charCodeAt(0).toString(16).padStart(4, "0")).join("");
  page.pushOperators(
    lib.beginText(),
    lib.setFontAndSize("FJ", 14),
    lib.moveText(x, y),
    lib.showText(lib.PDFHexString.of(hex)),
    lib.endText(),
  );
}

/** A fax picture, which pdf.js reads with its JBIG2 decoder. */
async function fax(lib: Lib, doc: PDFDocument, page: PDFPage) {
  const [w, h] = [400, 120];
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="100%" height="100%" fill="#fff"/>
    <path d="M20 20h90v80h-90zM140 30l80 60M240 20h20v80h-20zM290 20h20v80h-20zM340 20h20v80h-20z" stroke="#000" stroke-width="8"/></svg>`;
  const tiff = await sharp(Buffer.from(svg)).flatten({ background: "#fff" }).toColourspace("b-w").tiff({ compression: "ccittfax4", bitdepth: 1 }).toBuffer();
  const le = tiff.toString("latin1", 0, 2) === "II";
  const u16 = (o: number) => (le ? tiff.readUInt16LE(o) : tiff.readUInt16BE(o));
  const u32 = (o: number) => (le ? tiff.readUInt32LE(o) : tiff.readUInt32BE(o));
  const tags = new Map<number, { type: number; count: number; at: number }>();
  const ifd = u32(4);
  for (let i = 0; i < u16(ifd); i++) {
    const at = ifd + 2 + i * 12;
    tags.set(u16(at), { type: u16(at + 2), count: u32(at + 4), at: at + 8 });
  }
  const first = (tag: number) => {
    const t = tags.get(tag)!;
    if (t.count !== 1) throw new Error("expected a single strip");
    return t.type === 3 ? u16(t.at) : u32(t.at);
  };
  const data = tiff.subarray(first(273), first(273) + first(279));
  const image = doc.context.register(
    doc.context.stream(data, {
      Type: "XObject", Subtype: "Image", Width: w, Height: h, BitsPerComponent: 1, ColorSpace: "DeviceGray",
      Filter: "CCITTFaxDecode", DecodeParms: { K: -1, Columns: w, Rows: h, BlackIs1: first(262) === 1 },
    }),
  );
  page.node.setXObject(lib.PDFName.of("Fax"), image);
  page.pushOperators(
    lib.pushGraphicsState(),
    lib.concatTransformationMatrix(w, 0, 0, h, 60, 500),
    lib.drawObject("Fax"),
    lib.popGraphicsState(),
  );
}

/**
 * Nothing hidden in it, and one page for each thing pdf.js downloads for: a
 * CMap, a picture decoder, a symbol font and the colour profile for CMYK.
 */
async function everything(): Promise<Uint8Array> {
  const lib = await import("pdf-lib");
  const doc = await lib.PDFDocument.create();
  const heading = await doc.embedFont(lib.StandardFonts.Helvetica);
  const add = (title: string, font: PDFFont = heading) => {
    const page = doc.addPage([595, 842]);
    page.drawText(title, { x: 60, y: 760, size: 20, font });
    return page;
  };
  add("Plain page");
  japanese(lib, doc, add("Japanese"), "ANNUAL REPORT", 60, 700);
  await fax(lib, doc, add("Fax"));
  add("Symbols").drawText("αβγδε", { x: 60, y: 700, size: 24, font: await doc.embedFont(lib.StandardFonts.Symbol) });
  add("Print").drawRectangle({ x: 60, y: 600, width: 200, height: 40, color: lib.cmyk(0.9, 0.2, 0, 0.1) });
  return doc.save();
}

/** A name under a black bar, in the font that needs a CMap. */
async function hiddenJapanese(): Promise<Uint8Array> {
  const lib = await import("pdf-lib");
  const doc = await lib.PDFDocument.create();
  const page = doc.addPage([595, 842]);
  page.drawText("Account summary", { x: 60, y: 760, size: 20 });
  japanese(lib, doc, page, "QUILLFEATHER", 60, 700);
  page.drawRectangle({ x: 56, y: 694, width: 190, height: 22, color: lib.rgb(0, 0, 0) });
  return doc.save();
}

// ---- Driving the tool ----

const el = (page: Page, name: string) => page.locator(`[data-el="${name}"]`);
const panel = (page: Page, name: string) => page.locator(`[data-panel="${name}"]`);

/** Wait until one of these panels is the one showing. */
const reach = (page: Page, names: string[], timeout: number) =>
  expect(page.locator(names.map((n) => `[data-panel="${n}"]`).join(", ")).filter({ visible: true })).toHaveCount(1, {
    timeout,
  });

/** Choose a file and press Check, as far as the tool lets that go. */
async function check(page: Page, bytes: Uint8Array) {
  await el(page, "file-input").setInputFiles({
    name: "file.pdf", mimeType: "application/pdf", buffer: Buffer.from(bytes),
  });
  await reach(page, ["options", "error"], 30_000);
  if (await panel(page, "options").isVisible()) await el(page, "apply-btn").click();
  await reach(page, ["done", "error"], 60_000);
}

/** Nothing cached, so every download really has to happen. */
async function fresh(browser: Browser, baseURL: string, run: (page: Page) => Promise<void>) {
  const context = await browser.newContext({ baseURL });
  try {
    await run(await context.newPage());
  } finally {
    await context.close();
  }
}

async function expectNoResult(page: Page) {
  await expect(panel(page, "error")).toBeVisible();
  await expect(panel(page, "done")).toBeHidden();
  await expect(el(page, "err-title")).toHaveText(TITLE);
  await expect(el(page, "err-message")).toContainText("hasn't been checked");
  // Either could be taken for a verdict on the file, or for blame.
  await expect(panel(page, "error")).not.toContainText(/file is fine|different PDF|damaged/);
  await expect(page.locator("[data-reload]:visible")).toHaveCount(1);
}

// ---- Tests ----

test("no lost download ends in a clean result", async ({ browser, baseURL }) => {
  test.setTimeout(240_000);
  const bytes = await everything();

  const fetched = new Set<string>();
  await fresh(browser, baseURL!, async (page) => {
    await openTool(page, PATH);
    page.on("request", (r) => {
      // Stand-ins for ordinary fonts only change how letters look: see the last test.
      if (r.url().startsWith(baseURL!) && !/\/Liberation/.test(r.url())) fetched.add(new URL(r.url()).pathname);
    });
    await check(page, bytes);
    await expect(el(page, "report")).toHaveAttribute("data-verdict", "clear");
  });
  // If one of these is gone, the file above no longer tests what it's for.
  for (const part of [/\/cmaps\//, /\/jbig2\.wasm$/, /\/FoxitSymbol\.pfb$/, /\/qcms_bg\.wasm$/, /\/iccs\//, /pdf\.worker/]) {
    expect([...fetched].some((u) => part.test(u)), String(part)).toBe(true);
  }

  // Every one of them in turn, all listed together so that a failure says which.
  const outcome: Record<string, string> = {};
  for (const path of fetched) {
    await fresh(browser, baseURL!, async (page) => {
      await openTool(page, PATH);
      await page.context().route(`**${path}`, (r) => r.abort());
      await check(page, bytes);
      outcome[path] = (await panel(page, "done").isVisible())
        ? `result: ${await el(page, "report").getAttribute("data-verdict")}`
        : (await el(page, "err-title").textContent())!;
      if (outcome[path] === TITLE) await expectNoResult(page);
    });
  }
  expect(outcome).toEqual(Object.fromEntries([...fetched].map((path) => [path, TITLE])));
});

test("a file that isn't there any more counts as lost too", async ({ page }) => {
  await openTool(page, PATH);
  await page.context().route("**/cmaps/**", (r) => r.fulfill({ status: 404, body: "gone" }));
  await check(page, await everything());
  await expectNoResult(page);
});

test("a download cut off half way counts as lost", async ({ page, baseURL }) => {
  // Routing can only refuse or answer in full, so this is the site behind a
  // server that promises a whole character map, sends some of it and hangs up.
  let cut = 0;
  const server = createServer(async (req, res) => {
    if (req.url!.includes("/cmaps/")) {
      cut++;
      res.writeHead(200, { "content-length": "50000" });
      res.write(Buffer.alloc(1000));
      setTimeout(() => res.destroy(), 50);
      return;
    }
    const real = await fetch(baseURL + req.url!);
    res.writeHead(real.status, { "content-type": real.headers.get("content-type") ?? "application/octet-stream" });
    res.end(Buffer.from(await real.arrayBuffer()));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  try {
    await openTool(page, `http://127.0.0.1:${(server.address() as AddressInfo).port}${PATH}`);
    await check(page, await everything());
    expect(cut).toBeGreaterThan(0);
    await expectNoResult(page);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("text that needs a lost character map is never reported as absent", async ({ page }) => {
  const bytes = await hiddenJapanese();
  await openTool(page, PATH);
  await check(page, bytes);
  await expect(el(page, "report")).toHaveAttribute("data-verdict", "leak");

  await openTool(page, PATH);
  await page.context().route("**/cmaps/**", (r) => r.abort());
  await check(page, bytes);
  await expectNoResult(page);

  // The reload has to end in a real check.
  await page.context().unroute("**/cmaps/**");
  await Promise.all([page.waitForEvent("load"), page.locator("[data-reload]:visible").click()]);
  await page.locator('[data-ready="true"]').first().waitFor({ state: "attached" });
  await check(page, bytes);
  await expect(el(page, "report")).toHaveAttribute("data-verdict", "leak");
});

test("the connection coming back half way doesn't rescue the check", async ({ page }) => {
  await openTool(page, PATH);
  await page.context().route("**/cmaps/**", (r) => r.abort());
  // One page, so the preview made on opening is what needs the CMap.
  await el(page, "file-input").setInputFiles({
    name: "file.pdf", mimeType: "application/pdf", buffer: Buffer.from(await hiddenJapanese()),
  });
  await reach(page, ["options", "error"], 30_000);
  await page.context().unroute("**/cmaps/**");
  if (await panel(page, "options").isVisible()) await el(page, "apply-btn").click();
  await expectNoResult(page);
});

test("a damaged PDF is still called damaged", async ({ page }) => {
  await openTool(page, PATH);
  await el(page, "file-input").setInputFiles({
    name: "bad.pdf", mimeType: "application/pdf", buffer: Buffer.from("not a pdf at all"),
  });
  await expect(el(page, "err-title")).toHaveText("We couldn't open that PDF");
  await expect(el(page, "err-message")).toContainText("damaged");
});

test("a lost stand-in font doesn't hide what's under a bar", async ({ page }) => {
  // The page itself fetches these, for a font that is neither in the file nor on
  // the computer. The check goes by where the file puts its text and what colour
  // is there, not by the letters, so it still holds. Take away the computer's own
  // fonts so that one is needed.
  await page.addInitScript(() => {
    const Real = window.FontFace;
    window.FontFace = class extends Real {
      constructor(name: string, src: string | BufferSource, style?: FontFaceDescriptors) {
        super(name, typeof src === "string" ? src.replace(/local\([^)]*\),?/g, "") || "url(/none)" : src, style);
      }
    };
  });
  const lib = await import("pdf-lib");
  const doc = await lib.PDFDocument.create();
  const sheet = doc.addPage([595, 842]);
  const font = await doc.embedFont(lib.StandardFonts.Helvetica);
  sheet.drawText("An ordinary line", { x: 60, y: 760, size: 14, font });
  sheet.drawText("QUILLFEATHER", { x: 60, y: 700, size: 14, font });
  sheet.drawRectangle({ x: 56, y: 694, width: 130, height: 22, color: lib.rgb(0, 0, 0) });

  await openTool(page, PATH);
  let asked = 0;
  await page.context().route("**/standard_fonts/Liberation*", (r) => {
    asked++;
    return r.abort();
  });
  await check(page, await doc.save());
  expect(asked).toBeGreaterThan(0);
  await expect(panel(page, "done")).toBeVisible();
  await expect(el(page, "report")).toHaveAttribute("data-verdict", "leak");
});
