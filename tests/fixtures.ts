// -----------------------------------------------------------------------
// Test fixtures for the PDF tools.
//
// Nothing here is committed as a binary. Every fixture PDF is generated at
// test time, for two reasons: `.gitignore` forbids fixture blobs under
// `public/` (everything there ships to production), and a generated fixture
// lets a test assert what the INPUT contains before asserting what the output
// doesn't — which is the difference between proving redaction works and
// proving nothing at all.
// -----------------------------------------------------------------------

import { createHash } from "node:crypto";
import { crc32, deflateSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

/** The string the redaction tests hunt for. Must not appear in the output. */
export const SECRET = "CONFIDENTIAL-SECRET-12345";

/** Text placed at the same spot on page 2, which page 1's bar must NOT hide. */
export const PAGE2_TEXT = "PAGE-TWO-STAYS-VISIBLE";

/** A4 in PDF points. */
const PAGE_W = 595;
const PAGE_H = 842;

/**
 * Normalised (0–1, top-left origin) rect that generously encloses the secret
 * text on every page. The tests drag a box over exactly this, then sample the
 * same rect in the exported raster.
 */
export const SECRET_RECT = { x: 0.08, y: 0.12, w: 0.6, h: 0.1 };

/** A control rect low on the page that must stay untouched (light background). */
export const CONTROL_RECT = { x: 0.08, y: 0.6, w: 0.6, h: 0.1 };

/**
 * Build a multi-page PDF with real, extractable text.
 *
 * Page 1 carries SECRET, page 2 carries PAGE2_TEXT, both inside SECRET_RECT,
 * plus a line of body text inside CONTROL_RECT on each page.
 */
export async function makeTextPdf(pages = 2): Promise<Uint8Array> {
  const { PDFDocument, StandardFonts, rgb } = await import("pdf-lib");
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);

  for (let i = 0; i < pages; i++) {
    const page = doc.addPage([PAGE_W, PAGE_H]);
    page.drawText(i === 0 ? SECRET : PAGE2_TEXT, {
      x: 72,
      // Baseline chosen so the glyphs sit inside SECRET_RECT once the page is
      // flipped to top-left normalised coordinates.
      y: PAGE_H - 0.17 * PAGE_H,
      size: 18,
      font,
      color: rgb(0, 0, 0),
    });
    page.drawText(`Body text on page ${i + 1}. Nothing sensitive here.`, {
      x: 72,
      y: PAGE_H - 0.65 * PAGE_H,
      size: 12,
      font,
      color: rgb(0.1, 0.1, 0.1),
    });
  }
  return doc.save();
}

// ---- Boxes that must survive a bulk copy ---------------------------------

/** What each spot on makeDisplacedPdf's pages says. */
export const DISPLACED = {
  name: "Jane Example",
  header: "Customer 5520 1187",
  manual: "Door code ZX-4471",
  control: "Opening hours are nine to five.",
} as const;

/**
 * Where those spots are, normalised with a top-left origin. The name sits at a
 * different height on each page, which is what a box copied to "the same
 * place" can't cover.
 */
export const DISPLACED_RECTS = {
  header: { x: 0.08, y: 0.03, w: 0.5, h: 0.05 },
  name1: { x: 0.08, y: 0.18, w: 0.5, h: 0.05 },
  name2: { x: 0.08, y: 0.48, w: 0.5, h: 0.05 },
  manual: { x: 0.08, y: 0.68, w: 0.5, h: 0.05 },
  control: { x: 0.08, y: 0.88, w: 0.6, h: 0.05 },
} as const;

/**
 * Pages carrying the same header, the name in red at a different height on page 1
 * than on the rest, and one more private line from page 2 on. `sizes` gives
 * each page's size in points; the default is two A4 pages.
 */
export async function makeDisplacedPdf(
  sizes: [number, number][] = [
    [PAGE_W, PAGE_H],
    [PAGE_W, PAGE_H],
  ],
): Promise<Uint8Array> {
  const { PDFDocument, StandardFonts, rgb } = await import("pdf-lib");
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.HelveticaBold);
  sizes.forEach(([w, h], i) => {
    const page = doc.addPage([w, h]);
    const put = (text: string, r: { x: number; y: number; h: number }) =>
      page.drawText(text, {
        x: (r.x + 0.02) * w,
        y: h - (r.y + r.h * 0.7) * h,
        size: 18,
        font,
        color: text === DISPLACED.name ? rgb(0.93, 0.1, 0.1) : rgb(0, 0, 0),
      });
    put(DISPLACED.header, DISPLACED_RECTS.header);
    put(DISPLACED.name, i === 0 ? DISPLACED_RECTS.name1 : DISPLACED_RECTS.name2);
    if (i > 0) put(DISPLACED.manual, DISPLACED_RECTS.manual);
    put(DISPLACED.control, DISPLACED_RECTS.control);
  });
  return doc.save();
}

// ---- Encrypted fixture -------------------------------------------------
//
// pdf-lib cannot write encrypted PDFs and no qpdf/mutool exists on this
// machine, so the password fixture is assembled by hand against the PDF
// standard security handler (revision 2, RC4-40). It only has to be correct
// enough that pdf.js demands a password and then opens with the right one —
// which is exactly the code path the widget's password panel drives.

const PAD = Uint8Array.from([
  0x28, 0xbf, 0x4e, 0x5e, 0x4e, 0x75, 0x8a, 0x41, 0x64, 0x00, 0x4e, 0x56, 0xff,
  0xfa, 0x01, 0x08, 0x2e, 0x2e, 0x00, 0xb6, 0xd0, 0x68, 0x3e, 0x80, 0x2f, 0x0c,
  0xa9, 0xfe, 0x64, 0x53, 0x69, 0x7a,
]);

/** RC4. Node's OpenSSL 3 build no longer exposes it, so: 15 lines. */
function rc4(key: Uint8Array, data: Uint8Array): Uint8Array {
  const s = new Uint8Array(256);
  for (let i = 0; i < 256; i++) s[i] = i;
  for (let i = 0, j = 0; i < 256; i++) {
    j = (j + s[i] + key[i % key.length]) & 0xff;
    [s[i], s[j]] = [s[j], s[i]];
  }
  const out = new Uint8Array(data.length);
  for (let k = 0, i = 0, j = 0; k < data.length; k++) {
    i = (i + 1) & 0xff;
    j = (j + s[i]) & 0xff;
    [s[i], s[j]] = [s[j], s[i]];
    out[k] = data[k] ^ s[(s[i] + s[j]) & 0xff];
  }
  return out;
}

function md5(...parts: Uint8Array[]): Uint8Array {
  const h = createHash("md5");
  for (const p of parts) h.update(p);
  return new Uint8Array(h.digest());
}

/** Pad or truncate a password to the 32 bytes the handler expects. */
function padPassword(pw: string): Uint8Array {
  const bytes = new Uint8Array(32);
  const raw = new TextEncoder().encode(pw).slice(0, 32);
  bytes.set(raw);
  bytes.set(PAD.slice(0, 32 - raw.length), raw.length);
  return bytes;
}

const KEY_LEN = 5; // 40-bit
const PERMS = -4; // all operations allowed; bits 1–2 reserved and clear

function le32(n: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setInt32(0, n, true);
  return b;
}

/** Per-object key: Algorithm 1. */
function objectKey(key: Uint8Array, obj: number, gen: number): Uint8Array {
  const extra = Uint8Array.from([
    obj & 0xff,
    (obj >> 8) & 0xff,
    (obj >> 16) & 0xff,
    gen & 0xff,
    (gen >> 8) & 0xff,
  ]);
  return md5(key, extra).slice(0, Math.min(KEY_LEN + 5, 16));
}

const latin1 = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff);
const hex = (b: Uint8Array) =>
  [...b].map((n) => n.toString(16).padStart(2, "0")).join("");

/**
 * A one-page, RC4-40 encrypted PDF whose visible text is SECRET.
 * Opens with `password`; pdf.js raises PasswordException without it.
 */
export function makeEncryptedPdf(password: string): Uint8Array {
  const fileId = md5(latin1("latch-tools-fixture")); // any stable 16 bytes

  // Algorithm 3 — /O. With no separate owner password the user password is
  // used for both, which is the common single-password case.
  const oKey = md5(padPassword(password)).slice(0, KEY_LEN);
  const O = rc4(oKey, padPassword(password));

  // Algorithm 2 — the file encryption key. Derived from the USER password: get
  // this wrong and the file opens with an empty password instead.
  const key = md5(padPassword(password), O, le32(PERMS), fileId).slice(
    0,
    KEY_LEN,
  );
  // Algorithm 4 — /U for revision 2.
  const U = rc4(key, PAD);

  // The single content stream, encrypted under object 4's key.
  const content = latin1(
    `BT /F1 18 Tf 72 ${PAGE_H - 0.17 * PAGE_H} Td (${SECRET}) Tj ET\n`,
  );
  const encContent = rc4(objectKey(key, 4, 0), content);

  const objs: string[] = [];
  objs[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  objs[2] = "<< /Type /Pages /Kids [3 0 R] /Count 1 >>";
  objs[3] =
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] ` +
    `/Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>`;
  objs[5] =
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>";
  objs[6] =
    `<< /Filter /Standard /V 1 /R 2 /Length 40 /P ${PERMS} ` +
    `/O <${hex(O)}> /U <${hex(U)}> >>`;

  // Assemble with byte-accurate xref offsets.
  const chunks: Uint8Array[] = [];
  const offsets: number[] = [];
  let pos = 0;
  const push = (b: Uint8Array) => {
    chunks.push(b);
    pos += b.length;
  };

  push(latin1("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n"));
  for (const n of [1, 2, 3, 4, 5, 6]) {
    offsets[n] = pos;
    if (n === 4) {
      push(latin1(`4 0 obj\n<< /Length ${encContent.length} >>\nstream\n`));
      push(encContent);
      push(latin1("\nendstream\nendobj\n"));
    } else {
      push(latin1(`${n} 0 obj\n${objs[n]}\nendobj\n`));
    }
  }

  const xrefPos = pos;
  let xref = "xref\n0 7\n0000000000 65535 f \n";
  for (const n of [1, 2, 3, 4, 5, 6]) {
    xref += `${String(offsets[n]).padStart(10, "0")} 00000 n \n`;
  }
  push(latin1(xref));
  push(
    latin1(
      `trailer\n<< /Size 7 /Root 1 0 R /Encrypt 6 0 R ` +
        `/ID [<${hex(fileId)}> <${hex(fileId)}>] >>\n` +
        `startxref\n${xrefPos}\n%%EOF\n`,
    ),
  );

  const out = new Uint8Array(pos);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

// ---- Output inspection -------------------------------------------------

/**
 * Open a PDF with pdf.js under Node, using the same self-hosted asset set the
 * browser gets. Returns the loading task so callers can destroy it — the
 * document proxy alone has no teardown.
 */
async function openInNode(bytes: Uint8Array, password?: string) {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const base = fileURLToPath(
    new URL("../node_modules/pdfjs-dist/", import.meta.url),
  );
  const task = pdfjs.getDocument({
    // A copy every time: getDocument transfers the buffer and leaves the
    // caller's view detached, so a second inspection of the same PDF would
    // otherwise blow up inside the worker port.
    data: bytes.slice(),
    password,
    useSystemFonts: false,
    standardFontDataUrl: base + "standard_fonts/",
    cMapUrl: base + "cmaps/",
    cMapPacked: true,
  });
  return { task, doc: await task.promise };
}

/**
 * Extract text per page with pdf.js, exactly as a viewer or `pdftotext` would.
 * This is the assertion the product claim rests on: after redaction there must
 * be nothing here to find.
 */
export async function extractText(bytes: Uint8Array): Promise<string[]> {
  const { task, doc } = await openInNode(bytes);
  const pages: string[] = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const content = await (await doc.getPage(i)).getTextContent();
    pages.push(
      content.items
        .map((it) => ("str" in it ? it.str : ""))
        .join("")
        .trim(),
    );
  }
  await task.destroy();
  return pages;
}

/** How many text-drawing items each page holds. Zero proves rasterisation. */
export async function countTextItems(bytes: Uint8Array): Promise<number[]> {
  const { task, doc } = await openInNode(bytes);
  const counts: number[] = [];
  for (let i = 1; i <= doc.numPages; i++) {
    counts.push((await (await doc.getPage(i)).getTextContent()).items.length);
  }
  await task.destroy();
  return counts;
}

/**
 * Pull the embedded page rasters back out of an exported PDF, in page order.
 *
 * Decoding them is left to the browser (see sampleRect in the specs) — it has
 * a JPEG decoder and a canvas already, which keeps this dependency-free.
 */
export async function extractPageImages(
  bytes: Uint8Array,
): Promise<Uint8Array[]> {
  const { PDFDocument, PDFName, PDFDict, PDFRawStream } =
    await import("pdf-lib");
  const doc = await PDFDocument.load(bytes);
  const images: Uint8Array[] = [];
  for (const page of doc.getPages()) {
    const resources = page.node.Resources();
    const xobjects = resources?.lookupMaybe(PDFName.of("XObject"), PDFDict);
    if (!xobjects) continue;
    for (const [, ref] of xobjects.entries()) {
      const stream = doc.context.lookup(ref);
      if (
        stream instanceof PDFRawStream &&
        stream.dict.get(PDFName.of("Subtype")) === PDFName.of("Image")
      ) {
        images.push(stream.getContents());
        break; // one full-bleed raster per page
      }
    }
  }
  return images;
}

// ---- Image fixture -----------------------------------------------------

/**
 * A minimal RGBA PNG, written by hand so the tests can assert on exact pixel
 * values without pulling in an image library.
 *
 * The canvas is white, with a saturated block filling SECRET_RECT (which the
 * redaction must turn black) and another filling CONTROL_RECT (which it must
 * leave alone).
 */
export function makeTestPng(width = 800, height = 1000): Uint8Array {
  const px = new Uint8Array(width * height * 4).fill(255); // opaque white
  const fill = (
    r: { x: number; y: number; w: number; h: number },
    rgb: [number, number, number],
  ) => {
    for (
      let y = Math.round(r.y * height);
      y < Math.round((r.y + r.h) * height);
      y++
    ) {
      for (
        let x = Math.round(r.x * width);
        x < Math.round((r.x + r.w) * width);
        x++
      ) {
        const i = (y * width + x) * 4;
        px[i] = rgb[0];
        px[i + 1] = rgb[1];
        px[i + 2] = rgb[2];
      }
    }
  };
  fill(SECRET_RECT, [255, 235, 0]); // bright yellow — must end up black
  fill(CONTROL_RECT, [0, 200, 255]); // bright cyan — must survive untouched

  // Scanlines, each prefixed with filter type 0 (None).
  const raw = new Uint8Array(height * (width * 4 + 1));
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0;
    raw.set(
      px.subarray(y * width * 4, (y + 1) * width * 4),
      y * (width * 4 + 1) + 1,
    );
  }

  const chunk = (type: string, data: Uint8Array) => {
    const body = new Uint8Array(4 + type.length + data.length + 4);
    const view = new DataView(body.buffer);
    view.setUint32(0, data.length);
    body.set(latin1(type), 4);
    body.set(data, 8);
    view.setUint32(
      body.length - 4,
      crc32(Buffer.from(body.subarray(4, body.length - 4))),
    );
    return body;
  };

  const ihdr = new Uint8Array(13);
  const iv = new DataView(ihdr.buffer);
  iv.setUint32(0, width);
  iv.setUint32(4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // colour type: RGBA
  const parts = [
    Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", new Uint8Array(deflateSync(Buffer.from(raw)))),
    chunk("IEND", new Uint8Array(0)),
  ];
  const total = parts.reduce((n, c) => n + c.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of parts) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

// -----------------------------------------------------------------------
// Form fixtures, for /flatten-pdf/.
//
// The two flatten modes make opposite promises, so the fixture has to make both
// checkable from one document: rasterising must turn the field's VALUE into
// pixels and leave no text at all, while form-flattening must turn that same
// value into real extractable text.
//
// Note the value deliberately does NOT appear in the page's text content before
// flattening — it lives in the widget's appearance stream. That is what lets a
// test prove the crisp mode actually baked something in, rather than the value
// having been ordinary page text all along.
// -----------------------------------------------------------------------

/** The value typed into makeFormPdf's visible field. */
export const FORM_VALUE = "FORM-VALUE-98765";

/** The value in the field makeFormPdf hides when asked to. */
export const HIDDEN_VALUE = "HIDDEN-FIELD-54321";

/** Where the visible field sits, normalised (0–1, top-left origin). */
export const FIELD_RECT = { x: 0.1, y: 0.3, w: 0.5, h: 0.05 };

/**
 * Build a two-page PDF carrying a filled-in form field.
 *
 * Page 1 is A4 portrait and holds the field; page 2 is A4 landscape, so that
 * "page sizes and orientation are preserved" is a real assertion rather than a
 * tautology about a document where every page is the same shape.
 *
 * The field is drawn with no border and a white background on purpose: the only
 * dark pixels inside FIELD_RECT are then the value's own glyphs, so sampling
 * that rect in a rasterised page tests that the VALUE was baked in rather than
 * that a widget border was.
 */
export async function makeFormPdf(
  opts: { hidden?: boolean } = {},
): Promise<Uint8Array> {
  const { PDFDocument, PDFName, PDFNumber, StandardFonts, rgb } =
    await import("pdf-lib");
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);

  const page = doc.addPage([PAGE_W, PAGE_H]);
  page.drawText("Application form. Body text, nothing sensitive.", {
    x: 72,
    y: PAGE_H - 0.65 * PAGE_H,
    size: 12,
    font,
    color: rgb(0.1, 0.1, 0.1),
  });
  // Landscape, to catch an export that normalises every page to portrait.
  const landscape = doc.addPage([PAGE_H, PAGE_W]);
  landscape.drawText("Continuation page, landscape.", {
    x: 72,
    y: PAGE_W - 0.5 * PAGE_W,
    size: 12,
    font,
    color: rgb(0.1, 0.1, 0.1),
  });

  const form = doc.getForm();
  const field = form.createTextField("applicant.name");
  field.setText(FORM_VALUE);
  field.addToPage(page, {
    x: FIELD_RECT.x * PAGE_W,
    // pdf-lib measures from the bottom-left; FIELD_RECT is top-left.
    y: PAGE_H * (1 - FIELD_RECT.y - FIELD_RECT.h),
    width: FIELD_RECT.w * PAGE_W,
    height: FIELD_RECT.h * PAGE_H,
    borderWidth: 0,
    borderColor: rgb(1, 1, 1),
    backgroundColor: rgb(1, 1, 1),
    font,
  });
  // After addToPage, which is what creates the /DA entry this needs. Saving
  // regenerates the appearance stream at the new size.
  field.setFontSize(16);

  if (opts.hidden) {
    // A field flagged HIDDEN (/F bit 2). pdf.js honours the flag and leaves it
    // off the rendered page; pdf-lib's flatten() ignores it and would draw the
    // value in. /flatten-pdf/ has to refuse crisp mode rather than leak it.
    const secret = form.createTextField("applicant.hidden");
    secret.setText(HIDDEN_VALUE);
    secret.addToPage(page, {
      x: FIELD_RECT.x * PAGE_W,
      y: PAGE_H * 0.5,
      width: FIELD_RECT.w * PAGE_W,
      height: FIELD_RECT.h * PAGE_H,
      borderWidth: 0,
      borderColor: rgb(1, 1, 1),
      backgroundColor: rgb(1, 1, 1),
      font,
    });
    for (const widget of secret.acroField.getWidgets()) {
      widget.dict.set(PDFName.of("F"), PDFNumber.of(2));
    }
  }

  return doc.save();
}

/**
 * Count the terminal form fields in a PDF — the ones a flatten would act on.
 *
 * Entries without a type are the non-terminal parents of a dotted field name
 * ("applicant" for "applicant.name"); counting them would overstate the total.
 */
export async function countFormFields(bytes: Uint8Array): Promise<number> {
  const { task, doc } = await openInNode(bytes);
  const objects = (await doc.getFieldObjects()) as Record<
    string,
    { type?: string }[]
  > | null;
  let n = 0;
  if (objects) {
    for (const list of Object.values(objects)) {
      for (const f of list) if (f.type) n++;
    }
  }
  await task.destroy();
  return n;
}

/** Each page's size in points, with /Rotate applied — i.e. as displayed. */
export async function pageSizes(
  bytes: Uint8Array,
): Promise<{ w: number; h: number }[]> {
  const { task, doc } = await openInNode(bytes);
  const sizes: { w: number; h: number }[] = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const vp = (await doc.getPage(i)).getViewport({ scale: 1 });
    sizes.push({ w: Math.round(vp.width), h: Math.round(vp.height) });
  }
  await task.destroy();
  return sizes;
}

// -----------------------------------------------------------------------
// Fixtures for /sign-pdf/.
//
// The thing to prove is WHERE a signature lands and that the page underneath is
// untouched, on the documents where getting that wrong is easiest: rotated
// pages and pages whose visible area does not start at the origin. So the page
// is tinted edge to edge (a stamp with a white box around it would show against
// it), carries one line of real text in the middle (so "the text survived" is a
// real assertion, and nothing but the signature can be dark in a corner), and
// can be rotated, cropped, or left with an unbalanced graphics state.
// -----------------------------------------------------------------------

/** The page tint's luma (Rec. 601), which sampled blank page should match. */
export const PLACEMENT_LUMA = 198;

export interface PlacementPdfOptions {
  pages?: number;
  /** /Rotate, clockwise, as a viewer displays it. */
  rotate?: 0 | 90 | 180 | 270;
  /** [x0, y0, x1, y1] in user space; the MediaBox stays the full A4. */
  cropBox?: [number, number, number, number];
  /** Leave a stray `q` and a translate open at the end of the page content. */
  unbalanced?: boolean;
}

/** Text in the middle of page n, for extraction checks. */
export const placementText = (n: number) => `PLACEMENT-TEXT-PAGE-${n}`;

export async function makePlacementPdf(
  opts: PlacementPdfOptions = {},
): Promise<Uint8Array> {
  const {
    PDFDocument,
    StandardFonts,
    degrees,
    rgb,
    pushGraphicsState,
    concatTransformationMatrix,
  } = await import("pdf-lib");
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < (opts.pages ?? 1); i++) {
    const page = doc.addPage([PAGE_W, PAGE_H]);
    page.drawRectangle({
      x: 0,
      y: 0,
      width: PAGE_W,
      height: PAGE_H,
      color: rgb(1, 0.745, 0.353),
    });
    page.drawText(placementText(i + 1), {
      x: 215,
      y: 420,
      size: 16,
      font,
      color: rgb(0, 0, 0),
    });
    if (opts.cropBox) {
      const [x0, y0, x1, y1] = opts.cropBox;
      page.setCropBox(x0, y0, x1 - x0, y1 - y0);
    }
    if (opts.rotate) page.setRotation(degrees(opts.rotate));
    if (opts.unbalanced) {
      page.pushOperators(
        pushGraphicsState(),
        concatTransformationMatrix(1, 0, 0, 1, 120, -90),
      );
    }
  }
  return doc.save();
}

/**
 * A 400×160 signature stand-in: a black diagonal band from bottom-left to
 * top-right, so the other two corners of its bounding box are empty. Placed on
 * a tinted page, those empty corners must show the tint, which is what proves
 * the image went down with its transparency intact.
 *
 * `opaque` paints the empty area white instead of leaving it transparent, which
 * is what a photographed signature looks like before "remove white background".
 */
export function makeSignaturePng(opts: { opaque?: boolean } = {}): Uint8Array {
  const w = 400;
  const h = 160;
  const px = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const onBand = Math.abs(y - h * (1 - x / w)) < 9;
      if (onBand) {
        px[i + 3] = 255; // opaque black
      } else if (opts.opaque) {
        px[i] = px[i + 1] = px[i + 2] = px[i + 3] = 255;
      }
    }
  }
  const raw = new Uint8Array(h * (w * 4 + 1));
  for (let y = 0; y < h; y++) {
    raw.set(px.subarray(y * w * 4, (y + 1) * w * 4), y * (w * 4 + 1) + 1);
  }
  const chunk = (type: string, data: Uint8Array) => {
    const body = new Uint8Array(4 + type.length + data.length + 4);
    const view = new DataView(body.buffer);
    view.setUint32(0, data.length);
    body.set(latin1(type), 4);
    body.set(data, 8);
    view.setUint32(
      body.length - 4,
      crc32(Buffer.from(body.subarray(4, body.length - 4))),
    );
    return body;
  };
  const ihdr = new Uint8Array(13);
  const iv = new DataView(ihdr.buffer);
  iv.setUint32(0, w);
  iv.setUint32(4, h);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const parts = [
    Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", new Uint8Array(deflateSync(Buffer.from(raw)))),
    chunk("IEND", new Uint8Array(0)),
  ];
  const out = new Uint8Array(parts.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of parts) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

/**
 * How many images each page paints, from pdf.js's operator list. This counts
 * placements (a signature stamped twice paints twice), where the number of
 * image objects in the file counts how many times the picture is STORED.
 */
export async function countPaintedImages(bytes: Uint8Array): Promise<number[]> {
  const { task, doc } = await openInNode(bytes);
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const painted = new Set<number>([
    pdfjs.OPS.paintImageXObject,
    pdfjs.OPS.paintInlineImageXObject,
    pdfjs.OPS.paintImageMaskXObject,
  ]);
  const counts: number[] = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const ops = await (await doc.getPage(i)).getOperatorList();
    counts.push(ops.fnArray.filter((fn: number) => painted.has(fn)).length);
  }
  await task.destroy();
  return counts;
}

/** Image objects stored in the file (a PNG with transparency is two: image + mask). */
export async function countImageObjects(bytes: Uint8Array): Promise<number> {
  const { PDFDocument, PDFName, PDFRawStream } = await import("pdf-lib");
  const doc = await PDFDocument.load(bytes);
  let n = 0;
  for (const [, obj] of doc.context.enumerateIndirectObjects()) {
    if (
      obj instanceof PDFRawStream &&
      obj.dict.get(PDFName.of("Subtype")) === PDFName.of("Image")
    )
      n++;
  }
  return n;
}

// ---- Real encryption, via qpdf --------------------------------------------
//
// makeEncryptedPdf() above is hand-rolled RC4-40, the oldest scheme. Real
// files mostly use AES, and editing restrictions need an owner password that
// differs from the user's. The app itself ships qpdf for /sign-pdf/, so the
// tests use that same build to make (and inspect) such files.

type QpdfNode = {
  callMain(args: string[]): number;
  FS: {
    writeFile(p: string, d: Uint8Array): void;
    readFile(p: string): Uint8Array;
  };
};
let qpdfNode: Promise<QpdfNode> | null = null;
let qpdfSeq = 0;

async function qpdf(args: string[], input: Uint8Array) {
  qpdfNode ??= (async () => {
    const require = createRequire(import.meta.url);
    const create = require("@neslinesli93/qpdf-wasm") as (
      o: object,
    ) => Promise<QpdfNode>;
    const wasm = require.resolve("@neslinesli93/qpdf-wasm/dist/qpdf.wasm");
    return create({
      locateFile: () => wasm,
      print: () => {},
      printErr: () => {},
    });
  })();
  const q = await qpdfNode;
  const n = ++qpdfSeq;
  q.FS.writeFile(`/in${n}.pdf`, input);
  const code = q.callMain(
    args.map((a) =>
      a.replace("$IN", `/in${n}.pdf`).replace("$OUT", `/out${n}.pdf`),
    ),
  );
  let out: Uint8Array | null = null;
  try {
    out = q.FS.readFile(`/out${n}.pdf`);
  } catch {
    /* no output for --check-style runs or failures */
  }
  return { code, out };
}

/**
 * AES-256 encrypt `bytes`. `user` "" makes a file that opens without a
 * password; `restrictEditing` turns off changing the page, annotating and
 * filling forms, which is what "Restrict editing" in a PDF editor sets.
 */
export async function encryptWithQpdf(
  bytes: Uint8Array,
  opts: { user: string; owner: string; restrictEditing?: boolean },
): Promise<Uint8Array> {
  const { code, out } = await qpdf(
    [
      "$IN",
      "--encrypt",
      `--user-password=${opts.user}`,
      `--owner-password=${opts.owner}`,
      "--bits=256",
      ...(opts.restrictEditing
        ? ["--modify=none", "--annotate=n", "--form=n"]
        : []),
      "--",
      "$OUT",
    ],
    bytes,
  );
  if (code !== 0 || !out) throw new Error(`qpdf --encrypt exit ${code}`);
  return out;
}

/** Decrypt with qpdf, or null if `password` doesn't open it. */
export async function decryptWithQpdf(
  bytes: Uint8Array,
  password: string,
): Promise<Uint8Array | null> {
  const { code, out } = await qpdf(
    [`--password=${password}`, "--decrypt", "$IN", "$OUT"],
    bytes,
  );
  return code === 0 || code === 3 ? out : null;
}

/**
 * Is the file encrypted, whether or not it needs a password to open? Asked of
 * pdf.js, not qpdf: this qpdf build's --is-encrypted exits 2 ("not encrypted")
 * when the file needs a password it wasn't given.
 */
export async function isEncryptedFile(bytes: Uint8Array): Promise<boolean> {
  let opened: Awaited<ReturnType<typeof openInNode>>;
  try {
    opened = await openInNode(bytes);
  } catch (e) {
    if ((e as { name?: string })?.name === "PasswordException") return true;
    throw e;
  }
  const info = (await opened.doc.getMetadata()).info as {
    EncryptFilterName?: string | null;
  };
  await opened.task.destroy();
  return !!info?.EncryptFilterName;
}

// ---- A PDF that leaks everything ------------------------------------------
//
// For /remove-metadata-from-pdf/. Every category the tool claims to remove is
// planted here with a recognisable string, so a test can assert the string is
// in the input and absent from the output. Raw-byte searches are only honest on
// an expanded file (streams uncompressed, no object streams), so assertions go
// through expandPdf().

export const LEAK = {
  oldTitle: "OLD-TITLE-SECRET",
  title: "Final quarterly plan",
  author: "Jane Example",
  creator: "Word for Testing 16",
  xmpAuthor: "XMP-AUTHOR-NAME",
  historyAgent: "HISTORY-AGENT-TOOL",
  commentAuthor: "COMMENT-AUTHOR-NAME",
  deletedComment: "DELETED-COMMENT-TEXT",
  camera: "TestCam X100",
  attachment: "salaries.xlsx",
  attachmentBody: "ATTACHED-FILE-BODY",
  script: "SCRIPT-BODY-MARKER",
  pieceInfo: "PIECEINFO-PRIVATE-DATA",
  body: "VISIBLE-BODY-TEXT",
} as const;

/** An EXIF APP1 segment with Make, Model and a GPS IFD. Little-endian TIFF. */
function exifSegment(make: string, model: string): Uint8Array {
  const str = (s: string) => latin1(s + "\0");
  const mk = str(make);
  const md = str(model);
  // Layout: header(8) IFD0(2 + 3*12 + 4 = 42) → 50; strings; GPS IFD.
  const ifd0 = 8;
  const makeOff = ifd0 + 42;
  const modelOff = makeOff + mk.length;
  const gpsOff = modelOff + md.length;
  const tiff = new Uint8Array(gpsOff + 2 + 12 + 4);
  const dv = new DataView(tiff.buffer);
  tiff.set([0x49, 0x49, 0x2a, 0x00]);
  dv.setUint32(4, ifd0, true);
  dv.setUint16(ifd0, 3, true);
  const entry = (
    i: number,
    tag: number,
    type: number,
    n: number,
    v: number,
  ) => {
    const p = ifd0 + 2 + i * 12;
    dv.setUint16(p, tag, true);
    dv.setUint16(p + 2, type, true);
    dv.setUint32(p + 4, n, true);
    dv.setUint32(p + 8, v, true);
  };
  entry(0, 0x010f, 2, mk.length, makeOff);
  entry(1, 0x0110, 2, md.length, modelOff);
  entry(2, 0x8825, 4, 1, gpsOff);
  tiff.set(mk, makeOff);
  tiff.set(md, modelOff);
  // GPS IFD: one entry, GPSLatitudeRef = "N" (inline).
  dv.setUint16(gpsOff, 1, true);
  dv.setUint16(gpsOff + 2, 1, true);
  dv.setUint16(gpsOff + 4, 2, true);
  dv.setUint32(gpsOff + 6, 2, true);
  tiff.set(latin1("N\0"), gpsOff + 10);
  const body = new Uint8Array(6 + tiff.length);
  body.set(latin1("Exif\0\0"));
  body.set(tiff, 6);
  const seg = new Uint8Array(4 + body.length);
  seg.set([
    0xff,
    0xe1,
    ((body.length + 2) >> 8) & 0xff,
    (body.length + 2) & 0xff,
  ]);
  seg.set(body, 4);
  return seg;
}

/** A small real JPEG (via sharp) carrying camera EXIF with a GPS block. */
export async function makeGpsJpeg(): Promise<Uint8Array> {
  const require = createRequire(import.meta.url);
  const sharp = require("sharp") as (o: object) => {
    jpeg(): { toBuffer(): Promise<Buffer> };
  };
  const base = new Uint8Array(
    await sharp({
      create: { width: 64, height: 48, channels: 3, background: "#2a7" },
    })
      .jpeg()
      .toBuffer(),
  );
  const seg = exifSegment("TestCam", LEAK.camera);
  const out = new Uint8Array(base.length + seg.length);
  out.set(base.subarray(0, 2));
  out.set(seg, 2);
  out.set(base.subarray(2), 2 + seg.length);
  return out;
}

const XMP = `<?xpacket begin="﻿" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/">
 <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
  <rdf:Description rdf:about=""
    xmlns:dc="http://purl.org/dc/elements/1.1/"
    xmlns:xmp="http://ns.adobe.com/xap/1.0/"
    xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/"
    xmlns:stEvt="http://ns.adobe.com/xap/1.0/sType/ResourceEvent#">
   <dc:creator><rdf:Seq><rdf:li>${LEAK.xmpAuthor}</rdf:li></rdf:Seq></dc:creator>
   <xmp:CreatorTool>${LEAK.creator}</xmp:CreatorTool>
   <xmpMM:History><rdf:Seq>
    <rdf:li rdf:parseType="Resource"><stEvt:action>created</stEvt:action><stEvt:softwareAgent>${LEAK.historyAgent}</stEvt:softwareAgent></rdf:li>
    <rdf:li rdf:parseType="Resource"><stEvt:action>saved</stEvt:action></rdf:li>
    <rdf:li rdf:parseType="Resource"><stEvt:action>converted</stEvt:action></rdf:li>
   </rdf:Seq></xmpMM:History>
  </rdf:Description>
 </rdf:RDF>
</x:xmpmeta>
<?xpacket end="w"?>`;

/**
 * One page of visible text, plus every kind of hidden data the tool removes,
 * and then an incremental update on top (the way most editors save) that
 * changes the title and deletes a comment, leaving the old title and the
 * deleted comment still inside the file.
 */
export async function makeLeakyPdf(): Promise<Uint8Array> {
  const { PDFDocument, PDFName, PDFString, PDFHexString, StandardFonts } =
    await import("pdf-lib");
  const doc = await PDFDocument.create({ updateMetadata: false });
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([PAGE_W, PAGE_H]);
  page.drawText(LEAK.body, { x: 72, y: PAGE_H - 100, size: 18, font });

  doc.setAuthor(LEAK.author);
  // A literal string rather than setTitle()'s hex encoding, so the test can
  // find it in the raw bytes of the input.
  (
    doc.context.lookup(
      doc.context.trailerInfo.Info as import("pdf-lib").PDFRef,
    ) as import("pdf-lib").PDFDict
  ).set(PDFName.of("Title"), PDFString.of(LEAK.oldTitle));
  doc.setCreator(LEAK.creator);
  doc.setProducer("Fixture PDF Library 1.0");
  doc.setCreationDate(new Date("2024-03-05T10:00:00Z"));
  doc.setModificationDate(new Date("2024-03-06T11:00:00Z"));

  const ctx = doc.context;
  const xmp = ctx.stream(XMP, {
    Type: "Metadata",
    Subtype: "XML",
  });
  doc.catalog.set(PDFName.of("Metadata"), ctx.register(xmp));

  const jpg = await doc.embedJpg(await makeGpsJpeg());
  page.drawImage(jpg, { x: 72, y: 300, width: 128, height: 96 });

  // Two comments: one stays, one is deleted by the incremental update below.
  const comment = (text: string) =>
    ctx.register(
      ctx.obj({
        Type: "Annot",
        Subtype: "Text",
        Rect: [400, 700, 420, 720],
        Contents: PDFString.of(text),
        T: PDFString.of(LEAK.commentAuthor),
        M: PDFString.of("D:20240306110000Z"),
      }),
    );
  const kept = comment("Please check the totals");
  const deleted = comment(LEAK.deletedComment);
  page.node.set(PDFName.of("Annots"), ctx.obj([kept, deleted]));

  await doc.attach(latin1(LEAK.attachmentBody), LEAK.attachment, {
    mimeType: "application/vnd.ms-excel",
  });
  doc.addJavaScript("init", `/* ${LEAK.script} */ console.println(1);`);
  doc.catalog.set(
    PDFName.of("OpenAction"),
    ctx.obj({ S: "JavaScript", JS: PDFString.of(`/* ${LEAK.script} */`) }),
  );

  page.node.set(
    PDFName.of("PieceInfo"),
    ctx.obj({
      Illustrator: { Private: PDFString.of(LEAK.pieceInfo) },
    }),
  );
  page.node.set(
    PDFName.of("Thumb"),
    ctx.register(ctx.stream(new Uint8Array(12), { Width: 2, Height: 2 })),
  );
  ctx.trailerInfo.ID = ctx.obj([
    PDFHexString.of("00112233445566778899aabbccddeeff"),
    PDFHexString.of("00112233445566778899aabbccddeeff"),
  ]);

  // Classic xref table and no object streams, so the update can be appended by
  // hand and the planted strings are findable in the raw bytes of the input.
  const base = await doc.save({
    useObjectStreams: false,
    updateFieldAppearances: false,
  });

  // ---- Incremental update: new title, one comment removed. ----
  const infoRef = ctx.trailerInfo.Info as import("pdf-lib").PDFRef;
  const rootRef = ctx.trailerInfo.Root as import("pdf-lib").PDFRef;
  page.node.set(PDFName.of("Annots"), ctx.obj([kept]));
  const pageRef = page.ref;
  const text = new TextDecoder("latin1").decode(base);
  const prev = Number(/startxref\s+(\d+)\s+%%EOF\s*$/.exec(text)![1]);
  const size = ctx.largestObjectNumber + 1;
  const objs: [number, string][] = [
    [
      infoRef.objectNumber,
      `<< /Title (${LEAK.title}) /Author (${LEAK.author}) /Creator (${LEAK.creator}) >>`,
    ],
    [pageRef.objectNumber, page.node.toString()],
  ];
  let tail = "\n";
  const offsets: [number, number][] = [];
  for (const [num, body] of objs) {
    offsets.push([num, base.length + tail.length]);
    tail += `${num} 0 obj\n${body}\nendobj\n`;
  }
  const xrefAt = base.length + tail.length;
  tail += "xref\n";
  for (const [num, off] of offsets.sort((a, b) => a[0] - b[0])) {
    tail += `${num} 1\n${String(off).padStart(10, "0")} 00000 n \n`;
  }
  tail +=
    `trailer\n<< /Size ${size} /Root ${rootRef.toString()} /Info ${infoRef.toString()} ` +
    `/Prev ${prev} /ID [<00112233445566778899aabbccddeeff><00112233445566778899aabbccddeeff>] >>\n` +
    `startxref\n${xrefAt}\n%%EOF\n`;
  const out = new Uint8Array(base.length + tail.length);
  out.set(base);
  out.set(latin1(tail), base.length);
  return out;
}

/**
 * The same PDF with every stream uncompressed and no object streams, via
 * qpdf's QDF mode, so a raw-byte search means what it says. Pass the password
 * for an encrypted file.
 */
export async function expandPdf(
  bytes: Uint8Array,
  password = "",
): Promise<string> {
  const { code, out } = await qpdf(
    [
      `--password=${password}`,
      "--qdf",
      "--object-streams=disable",
      "--decrypt",
      "$IN",
      "$OUT",
    ],
    bytes,
  );
  if ((code !== 0 && code !== 3) || !out)
    throw new Error(`qpdf --qdf exit ${code}`);
  return new TextDecoder("latin1").decode(out);
}

/** Raw search of a file as stored (no expansion). */
export function rawContains(bytes: Uint8Array, s: string): boolean {
  return new TextDecoder("latin1").decode(bytes).includes(s);
}

/**
 * What a viewer reads as the document's properties: pdf.js's Info dictionary
 * and the raw XMP packet. A second opinion for tools that write them, read by
 * code that shares nothing with the code under test.
 */
export async function readPdfInfo(
  bytes: Uint8Array,
  password = "",
): Promise<{ info: Record<string, unknown>; xmp: string }> {
  const { task, doc } = await openInNode(bytes, password || undefined);
  const meta = await doc.getMetadata();
  await task.destroy();
  return {
    info: meta.info as Record<string, unknown>,
    xmp: meta.metadata?.getRaw() ?? "",
  };
}

/**
 * A one-page PDF whose XMP packet is `xmp` and whose Info dictionary holds
 * `info` (literal strings). No Info at all when `info` is null.
 */
export async function makeXmpPdf(
  xmp: string | null,
  info: Record<string, string> | null,
): Promise<Uint8Array> {
  const { PDFDocument, PDFName, PDFString, StandardFonts } = await import(
    "pdf-lib"
  );
  const doc = await PDFDocument.create({ updateMetadata: false });
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([PAGE_W, PAGE_H]);
  page.drawText(LEAK.body, { x: 72, y: PAGE_H - 100, size: 18, font });
  const ctx = doc.context;
  if (info) {
    const dict = ctx.obj({});
    for (const [k, v] of Object.entries(info))
      dict.set(PDFName.of(k), PDFString.of(v));
    ctx.trailerInfo.Info = ctx.register(dict);
  } else {
    ctx.trailerInfo.Info = undefined;
  }
  if (xmp !== null) {
    doc.catalog.set(
      PDFName.of("Metadata"),
      ctx.register(ctx.stream(xmp, { Type: "Metadata", Subtype: "XML" })),
    );
  }
  return doc.save({ useObjectStreams: false, updateFieldAppearances: false });
}

/**
 * A one-page PDF, written by hand, whose content stream keeps its /Length in
 * an object of its own, the way a great many real files do (about half of the
 * PDFs on the machine this was written on). pdf-lib never writes a file like
 * this, so no fixture built with it can stand in.
 */
export function makeIndirectLengthPdf(): Uint8Array {
  const content = `BT /F1 18 Tf 72 742 Td (${LEAK.body}) Tj ET\n`;
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Contents 4 0 R /Resources << /Font << /F1 6 0 R >> >> >>`,
    `<< /Length 5 0 R >>\nstream\n${content}endstream`,
    String(content.length),
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Title (${LEAK.title}) /Author (${LEAK.author}) >>`,
  ];
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objs.forEach((body, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefAt = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) out += `${String(off).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R /Info 7 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  return latin1(out);
}

/** pdf.js's view of what a file allows: null for "everything". */
export async function permissionsOf(
  bytes: Uint8Array,
  password = "",
): Promise<number[] | null> {
  const { task, doc } = await openInNode(bytes, password || undefined);
  const p = await doc.getPermissions();
  await task.destroy();
  return p ? [...p].sort((a, b) => a - b) : null;
}

// ---- Find-and-redact fixtures ------------------------------------------
//
// The question these answer is "did every character of every match end up
// under a bar?", and text extraction can't answer it: the output has no text
// at all, matched or not. So every target is printed in a saturated red that
// nothing else on the page uses, and the test counts red pixels in the
// exported rasters. Zero means every target was fully covered; any red left
// is a target character still readable. One red word is deliberately NOT a
// target (FIND_CONTROL_RED), which proves the export keeps colour, so zero red
// can't come from a bug that greys out the whole page.
//
// The rest of each line sits right up against the targets, the way a label
// sits next to its value on a real statement. In makeFindPdf it's blue, so a
// test can count how much of it the boxes covered.
// -----------------------------------------------------------------------

export const FIND = {
  name: "Jane Example",
  sortCode: "20-45-67",
  account: "41234567",
  email: "jane.example@example.co.uk",
  phone: "+44 20 7946 0958",
  card: "4111 1111 1111 1111",
  nino: "AB 12 34 56 C",
  iban: "GB33 BUKB 2045 6741 2345 67",
} as const;

/** Printed in red but never searched for: must survive the export. */
export const FIND_CONTROL_RED = "KEEP-THIS-RED";

/** Saturated red: the only colour the red-pixel count looks for. */
const TARGET_RED = [0.93, 0.1, 0.1] as const;

/** makeFindPdf's non-target text, which no box should cover. */
const LABEL_BLUE = [0.1, 0.2, 0.8] as const;

/**
 * Four pages:
 * 1. Helvetica on white. A name that wraps across a line break. The control.
 * 2. Times, one line on a grey table row, one white-on-navy line whose target
 *    is a lighter red so it still reads as ink against the dark background.
 * 3. Courier, on a page with /Rotate 90.
 * 4. A picture of text and nothing else, which search must report as
 *    unreadable rather than silently pass over.
 */
export async function makeFindPdf(): Promise<Uint8Array> {
  const { PDFDocument, StandardFonts, rgb, degrees } = await import("pdf-lib");
  const doc = await PDFDocument.create();
  const red = rgb(...TARGET_RED);
  // Everything that isn't a target is blue, so a test can also count what a
  // box covered that it shouldn't have: the label right next to a number.
  const black = rgb(...LABEL_BLUE);

  type Seg = [text: string, target: boolean];
  const lines: Seg[][] = [
    [["Sort code: ", false], [FIND.sortCode, true], ["  Account number: ", false], [FIND.account, true]],
    [["Contact ", false], [FIND.email, true], [" or call ", false], [FIND.phone, true], [" today.", false]],
    [["Card ", false], [FIND.card, true], ["  NI number ", false], [FIND.nino, true]],
    [["IBAN: ", false], [FIND.iban, true], [" BIC BUKBGB22", false]],
    [["Dear ", false], ["Jane", true]],
    [["Example", true], [", thank you for your letter. ", false], [FIND_CONTROL_RED, false]],
  ];

  const draw = async (
    page: import("pdf-lib").PDFPage,
    fontName: (typeof StandardFonts)[keyof typeof StandardFonts],
    size: number,
    startY: number,
    opts: { shadeLine?: number; darkLine?: number } = {},
  ) => {
    const font = await doc.embedFont(fontName);
    let y = startY;
    lines.forEach((ln, i) => {
      const width = ln.reduce((w, [t]) => w + font.widthOfTextAtSize(t, size), 0);
      if (i === opts.shadeLine)
        page.drawRectangle({ x: 44, y: y - size * 0.35, width: width + 12, height: size * 1.4, color: rgb(0.9, 0.91, 0.93) });
      if (i === opts.darkLine)
        page.drawRectangle({ x: 44, y: y - size * 0.35, width: width + 12, height: size * 1.4, color: rgb(0.1, 0.14, 0.3) });
      let x = 50;
      for (const [t, target] of ln) {
        const isControl = t === FIND_CONTROL_RED;
        const color = target || isControl
          ? i === opts.darkLine ? rgb(1, 0.38, 0.38) : red
          : i === opts.darkLine ? rgb(1, 1, 1) : black;
        page.drawText(t, { x, y, size, font, color });
        x += font.widthOfTextAtSize(t, size);
      }
      y -= size * 2;
    });
  };

  await draw(doc.addPage([PAGE_W, PAGE_H]), StandardFonts.Helvetica, 11, 760);
  await draw(doc.addPage([PAGE_W, PAGE_H]), StandardFonts.TimesRoman, 12, 760, { shadeLine: 1, darkLine: 3 });
  const rotated = doc.addPage([PAGE_W, PAGE_H]);
  rotated.setRotation(degrees(90));
  await draw(rotated, StandardFonts.Courier, 10, 760);

  const scan = doc.addPage([PAGE_W, PAGE_H]);
  const png = await doc.embedPng(makeTestPng(400, 500));
  scan.drawImage(png, { x: 60, y: 200, width: 400, height: 500 });

  return doc.save();
}

/**
 * The same kind of statement, printed to PDF by Chromium from HTML: a table
 * with zebra rows, a justified paragraph, the browser's own text layout and
 * font embedding. This is what "Save as PDF" from a bank's website produces.
 *
 * `font` matters more than it looks: pdf.js only reports an embedded font's
 * generic family, so the find code estimates positions with the browser's own
 * sans-serif. A condensed face like Impact or a wide one like Verdana makes
 * that estimate wrong by whole characters, which only the ink step corrects.
 */
export async function makeChromeStatementPdf(
  font = "Arial, Helvetica, sans-serif",
): Promise<Uint8Array> {
  const { chromium } = await import("@playwright/test");
  const t = (s: string) => `<span style="color:#ee1a1a">${s}</span>`;
  const html = `<!doctype html><html><body style="font-family:${font};font-size:11px;padding:28px;color:#111">
<h2>Northwind Bank plc · Current account statement</h2>
<p>Statement period 01-10-24 to 31-10-24 · Page 1 of 1</p>
<p>Sort code: ${t(FIND.sortCode)} &nbsp; Account number: ${t(FIND.account)} &nbsp; IBAN: ${t(FIND.iban)}</p>
<p>Questions? Email ${t(FIND.email)} or call ${t(FIND.phone)}.</p>
<table style="border-collapse:collapse;width:100%">
<tr style="background:#e8eaee"><th align=left>Date</th><th align=left>Description</th><th align=right>Out</th><th align=right>Balance</th></tr>
<tr><td>01-10-24</td><td>Card payment ${t(FIND.card)} TESCO 2231</td><td align=right>45.20</td><td align=right>1,204.80</td></tr>
<tr style="background:#f1f3f6"><td>02-10-24</td><td>Transfer to J SMITH ${t("40-11-22")} ${t("87654321")}</td><td align=right>300.00</td><td align=right>904.80</td></tr>
<tr><td>03-10-24</td><td>Reference 20241003 SALARY ACME LTD</td><td align=right></td><td align=right>3,354.80</td></tr>
</table>
<p style="text-align:justify;width:320px">This statement is addressed to ${t("Jane")} ${t("Example")} at the address we hold. Keep it safe. ${FIND_CONTROL_RED.replace(/.+/, (s) => t(s))}</p>
</body></html>`;
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.setContent(html);
    return new Uint8Array(await page.pdf({ format: "A4", printBackground: true }));
  } finally {
    await browser.close();
  }
}

/**
 * A scanned statement with an OCR text layer, the way a scanner app or
 * Acrobat's "Recognise text" leaves one: the page is a picture, and over it
 * sits invisible text, one word at a time, roughly where the OCR thought each
 * word was. Roughly is the point. The layer here is deliberately a little off
 * (shifted right, squeezed narrower), so a box placed from the text alone
 * misses the picture's real letters, and only fitting to the ink covers them.
 *
 * Built from a Chromium screenshot so it runs anywhere the suite does.
 */
export async function makeOcrScanPdf(): Promise<Uint8Array> {
  const { chromium } = await import("@playwright/test");
  const { PDFDocument, StandardFonts } = await import("pdf-lib");
  const lines = [
    `Sort code: [${FIND.sortCode}] Account number: [${FIND.account}]`,
    `Email [${FIND.email}] or call [${FIND.phone}]`,
    `Card [${FIND.card}] IBAN [${FIND.iban}]`,
    `Addressed to [Jane] [Example] at the address we hold. [${FIND_CONTROL_RED}]`,
  ];
  // Every word its own span, so its box can be measured; [targets] in red.
  const html = `<!doctype html><html><body style="margin:0;padding:40px;width:780px;background:#f6f5f1;font:20px Arial,Helvetica,sans-serif;color:#151515">
${lines
  .map(
    (l) =>
      `<p style="margin:0 0 26px">${l
        .replace(/\[([^\]]+)\]/g, (_, t: string) => t.split(" ").map((w) => `<w style="color:#ee1a1a">${w}</w>`).join(" "))
        .split(/ (?![^<]*>)/)
        .map((w) => (w.startsWith("<w") ? w : `<w>${w}</w>`))
        .join(" ")}</p>`,
  )
  .join("\n")}</body></html>`;

  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 860, height: 1100 }, deviceScaleFactor: 2 });
    await page.setContent(html);
    const words = await page.$$eval("w", (els) =>
      els.map((e) => {
        const r = e.getBoundingClientRect();
        return { t: e.textContent ?? "", x: r.left, y: r.top, w: r.width, h: r.height };
      }),
    );
    const png = await page.screenshot({ type: "png" });

    // 1 CSS px = 0.75 pt, so the 860×1100 page is 645×825 pt.
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const pg = doc.addPage([645, 825]);
    pg.drawImage(await doc.embedPng(png), { x: 0, y: 0, width: 645, height: 825 });
    for (const wd of words) {
      if (!wd.t.trim()) continue;
      const pt = { x: wd.x * 0.75, y: wd.y * 0.75, w: wd.w * 0.75, h: wd.h * 0.75 };
      // Off the way OCR is off: 6% late, 8% narrow.
      const size = (pt.w * 0.92) / font.widthOfTextAtSize(wd.t, 1);
      pg.drawText(wd.t, {
        x: pt.x + pt.w * 0.06,
        y: 825 - (pt.y + pt.h * 0.8),
        size,
        font,
        opacity: 0,
      });
    }
    return doc.save();
  } finally {
    await browser.close();
  }
}

// ---- A filled-in tax form ----------------------------------------------
//
// Shaped like the 2026 Form 1040, which is where the bug it guards against was
// found: nine-digit boxes with no dashes, whose values are drawn after all the
// printed text. Flattened, the first value lands straight after the footer
// date in the text pdf.js returns, with nothing between them.

/** Made-up or long-retired specimen numbers, not anybody's. */
export const TAX = {
  ssn: "123-45-6789",
  spouse: "078-05-1120",
  /** Total income, which has to stay readable. */
  income: "84,250",
};

/** Where each value sits, normalised (0–1, top-left origin). */
export const TAX_RECTS = {
  ssn: { x: 0.6, y: 0.1, w: 0.3, h: 0.025 },
  spouse: { x: 0.6, y: 0.15, w: 0.3, h: 0.025 },
  income: { x: 0.6, y: 0.5, w: 0.3, h: 0.025 },
};

export async function makeTaxFormPdf(flatten: boolean): Promise<Uint8Array> {
  const { PDFDocument, StandardFonts, rgb } = await import("pdf-lib");
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([PAGE_W, PAGE_H]);
  const print = (text: string, x: number, y: number) =>
    page.drawText(text, { x, y: PAGE_H * (1 - y), size: 9, font });
  print("Your social security number", 72, 0.095);
  print("Spouse's social security number", 72, 0.145);
  print("9 Total income", 72, 0.52);
  print("Form 1040 (2026) Created 11/17/26", 380, 0.96);

  const form = doc.getForm();
  const fill = (name: string, value: string, comb: boolean) => {
    const r = TAX_RECTS[name as keyof typeof TAX_RECTS];
    const field = form.createTextField(name);
    if (comb) {
      field.setMaxLength(value.length);
      field.enableCombing();
    }
    field.setText(value);
    field.addToPage(page, {
      x: r.x * PAGE_W,
      y: PAGE_H * (1 - r.y - r.h),
      width: r.w * PAGE_W,
      height: r.h * PAGE_H,
      borderWidth: 0,
      backgroundColor: rgb(1, 1, 1),
      font,
    });
    field.setFontSize(9);
  };
  fill("ssn", TAX.ssn.replace(/-/g, ""), true);
  fill("spouse", TAX.spouse.replace(/-/g, ""), true);
  fill("income", TAX.income, false);
  if (flatten) form.flatten();
  return doc.save();
}

// ---- A file that needs downloads ----------------------------------------
//
// pdf.js fetches these only when a page needs one, and leaves out whatever
// did if it can't. The two drawing functions are the ones in
// check-pdf-lost-downloads.spec.ts.

/** Draw `text` in a Japanese font that isn't in the file, which needs a CMap. */
function japanese(lib: typeof import("pdf-lib"), doc: import("pdf-lib").PDFDocument, page: import("pdf-lib").PDFPage, text: string, x: number, y: number) {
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
async function fax(lib: typeof import("pdf-lib"), doc: import("pdf-lib").PDFDocument, page: import("pdf-lib").PDFPage) {
  const [w, h] = [400, 120];
  const { default: sharp } = await import("sharp");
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

/** What each page of makeDownloadsPdf has on it, and where. */
export const DOWNLOADS = [
  { what: "a character map", part: "**/cmaps/**", at: { x: 0.1, y: 0.145, w: 0.4, h: 0.03 } },
  { what: "a picture decoder", part: "**/jbig2*", at: { x: 0.1, y: 0.264, w: 0.67, h: 0.142 } },
  { what: "a symbol font", part: "**/FoxitSymbol*", at: { x: 0.1, y: 0.13, w: 0.15, h: 0.045 } },
  { what: "a colour profile", part: "**/{qcms*,iccs/**}", at: { x: 0.11, y: 0.245, w: 0.3, h: 0.035 } },
] as const;

/**
 * Four pages, each needing one of DOWNLOADS, in that order, after `plain`
 * pages that need nothing.
 */
export async function makeDownloadsPdf(plain = 0): Promise<Uint8Array> {
  const lib = await import("pdf-lib");
  const doc = await lib.PDFDocument.create();
  const heading = await doc.embedFont(lib.StandardFonts.Helvetica);
  const add = (title: string) => {
    const page = doc.addPage([595, 842]);
    page.drawText(title, { x: 60, y: 790, size: 20, font: heading });
    return page;
  };
  for (let i = 0; i < plain; i++) add(`Plain ${i + 1}`);
  japanese(lib, doc, add("Japanese"), "ANNUAL REPORT", 60, 700);
  await fax(lib, doc, add("Fax"));
  add("Symbols").drawText("\u03b1\u03b2\u03b3\u03b4\u03b5", {
    x: 60,
    y: 700,
    size: 24,
    font: await doc.embedFont(lib.StandardFonts.Symbol),
  });
  add("Print").drawRectangle({
    x: 60,
    y: 600,
    width: 200,
    height: 40,
    color: lib.cmyk(0.9, 0.2, 0, 0.1),
  });
  return doc.save();
}
