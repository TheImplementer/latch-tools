// Saves an email as a PDF.
//
// The browser lays the email out and draws it, so it looks as it does on
// screen, in whatever script or emoji it uses, with no fonts to bundle. Each
// page is that picture. The words are then laid over it invisibly, each one in
// its own place, so the PDF can still be searched, copied from and redacted.

import {
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFRawStream,
  PDFString,
  type PDFRef,
} from "pdf-lib";
import { EmailError, type Address, type Email } from "./email";
import { formatAddress, formatDate } from "./emailFormat";
import { emailDocument, emailFrame, escapeHtml, prepareEmail } from "./emailHtml";

export type Paper = "a4" | "letter";
const PAPER: Record<Paper, [number, number]> = { a4: [595.28, 841.89], letter: [612, 792] };
const MARGIN = 36; // points
const PX = 0.75; // points in a CSS pixel
const SHARPNESS = 2.5; // pixels drawn for each CSS pixel: 240 dpi
const MAX_PAGES = 500;

interface Box { x: number; y: number; w: number; h: number }
interface Word extends Box { text: string }
interface Link extends Box { url: string }

/** Part of the document, laid out on its own so its CSS stays its own. */
interface Strip {
  picture: HTMLImageElement;
  top: number;
  height: number;
  /** Under 1 when the content is too wide for the page and is shrunk to fit. */
  scale: number;
  words: Word[];
  links: Link[];
  /** Things a page break shouldn't cut through. */
  solid: Box[];
}

export interface PdfResult {
  bytes: Uint8Array;
  pages: number;
}

export async function emailToPdf(
  email: Email,
  paper: Paper,
  progress: (share: number) => void = () => {},
  cancelled: () => boolean = () => false,
): Promise<PdfResult> {
  const [paperW, paperH] = PAPER[paper];
  const width = Math.floor((paperW - MARGIN * 2) / PX);
  const pageHeight = Math.floor((paperH - MARGIN * 2) / PX);

  const prepared = prepareEmail(email);
  const strips: Strip[] = [];
  let top = 0;
  for (const html of [
    emailDocument({ css: HEADER_CSS, bodyAttributes: "", body: headerHtml(email, prepared.inline) }),
    emailDocument(prepared),
  ]) {
    const strip = await layOut(html, width, top);
    strips.push(strip);
    top += strip.height;
  }
  const total = top;

  const breaks = pageBreaks(strips.flatMap((s) => s.solid), total, pageHeight);
  if (breaks.length > MAX_PAGES)
    throw new EmailError(
      "TOO_LONG",
      `This email would need ${breaks.length} pages, and the limit is ${MAX_PAGES}.`,
    );

  const pdf = await PDFDocument.create();
  pdf.setTitle(email.subject || "Email");
  pdf.setProducer("Latch Tools");
  pdf.setCreator("Latch Tools");
  const text = new HiddenText(pdf);
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(width * SHARPNESS);

  for (const [i, from] of breaks.entries()) {
    if (cancelled()) throw new EmailError("CANCELLED", "Cancelled.");
    const to = breaks[i + 1] ?? total;
    const height = Math.max(1, to - from);
    canvas.height = Math.max(1, Math.ceil(height * SHARPNESS));
    const g = canvas.getContext("2d", { willReadFrequently: true });
    if (!g) throw new EmailError("NO_MEMORY", "The browser ran out of memory while drawing the pages.");
    g.fillStyle = "#fff";
    g.fillRect(0, 0, canvas.width, canvas.height);
    const page = pdf.addPage([paperW, paperH]);
    const place = (b: Box) => ({
      x: MARGIN + b.x * PX,
      y: paperH - MARGIN - (b.y - from + b.h) * PX,
      w: b.w * PX,
      h: b.h * PX,
    });
    const mid = (b: Box) => b.y + b.h / 2;
    const here = (b: Box) => mid(b) >= from && mid(b) < to;

    for (const s of strips) {
      const a = Math.max(from, s.top);
      const z = Math.min(to, s.top + s.height);
      if (z <= a) continue;
      const k = SHARPNESS * s.scale;
      g.save();
      g.beginPath();
      g.rect(0, (a - from) * SHARPNESS, canvas.width, (z - a) * SHARPNESS);
      g.clip();
      g.drawImage(
        s.picture,
        0,
        (s.top - from) * SHARPNESS,
        s.picture.width * k,
        s.picture.height * k,
      );
      g.restore();
    }
    const image = await pageImage(pdf, g);
    const ops = [
      `q ${width * PX} 0 0 ${(canvas.height / SHARPNESS) * PX} ${MARGIN} ${paperH - MARGIN - (canvas.height / SHARPNESS) * PX} cm /P Do Q`,
      text.draw(strips.flatMap((s) => s.words).filter(here).map((w) => ({ ...place(w), text: w.text }))),
    ];
    page.node.set(PDFName.of("Contents"), pdf.context.register(pdf.context.flateStream(ops.join("\n"))));
    page.node.set(
      PDFName.of("Resources"),
      pdf.context.obj({ XObject: { P: image }, Font: text.resources() }),
    );
    const links = strips.flatMap((s) => s.links).filter(here);
    if (links.length)
      page.node.set(
        PDFName.of("Annots"),
        pdf.context.obj(
          links.map((l) => {
            const b = place(l);
            return pdf.context.register(
              pdf.context.obj({
                Type: "Annot",
                Subtype: "Link",
                Rect: [b.x, b.y, b.x + b.w, b.y + b.h],
                Border: [0, 0, 0],
                F: 4,
                A: { S: "URI", URI: PDFString.of(asciiUrl(l.url)) },
              }),
            );
          }),
        ),
      );
    progress((i + 1) / breaks.length);
    await new Promise((r) => setTimeout(r)); // let the page repaint
  }
  canvas.width = canvas.height = 0;
  text.finish();
  return { bytes: await pdf.save(), pages: breaks.length };
}

/** Escaped for a PDF string: only plain characters, and no loose brackets. */
function asciiUrl(url: string): string {
  let safe = url;
  try {
    safe = new URL(url).href;
  } catch {
    // Keep it as written.
  }
  return safe
    .replace(/[^\x21-\x7e]/gu, (c) => {
      try {
        return encodeURIComponent(c);
      } catch {
        return "";
      }
    })
    .replace(/[\\()]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
}

// ---- The block at the top --------------------------------------------------

const HEADER_CSS =
  "h1{font-size:20px;line-height:1.3;margin:0 0 12px}table{border-collapse:collapse;font-size:13px}th{text-align:left;vertical-align:top;color:#555;font-weight:400;padding:2px 14px 2px 0;white-space:nowrap}td{padding:2px 0;overflow-wrap:anywhere}body{padding-bottom:18px}hr{border:0;border-top:1px solid #999;margin:14px 0 0}";

function headerHtml(email: Email, inline: Set<unknown>): string {
  const people = (list: Address[]) => list.map(formatAddress).join(", ");
  const rows: [string, string][] = [
    ["From", people(email.from)],
    ["To", people(email.to)],
    ["Cc", people(email.cc)],
    ["Bcc", people(email.bcc)],
    ["Date", formatDate(email.date)],
  ];
  const files = email.attachments.filter((a) => !inline.has(a)).map((a) => a.name);
  if (files.length) rows.push(["Attachments", files.join(", ")]);
  return (
    `<h1>${escapeHtml(email.subject || "(No subject)")}</h1><table>` +
    rows
      .filter(([, v]) => v)
      .map(([k, v]) => `<tr><th>${k}</th><td>${escapeHtml(v)}</td></tr>`).join("") +
    "</table><hr>"
  );
}

// ---- Layout ------------------------------------------------------------------

async function layOut(html: string, width: number, top: number): Promise<Strip> {
  const frame = emailFrame(html);
  frame.setAttribute("aria-hidden", "true");
  frame.tabIndex = -1;
  frame.style.cssText = `position:fixed;left:-20000px;top:0;width:${width}px;height:1000px;border:0;visibility:hidden`;
  const loaded = new Promise<void>((r) => frame.addEventListener("load", () => r(), { once: true }));
  document.body.append(frame);
  try {
    await loaded;
    const doc = frame.contentDocument!;
    const view = frame.contentWindow!;
    flattenMedia(doc, view as Window & typeof globalThis);

    // Content that won't fit is given the room it wants, then shrunk.
    const root = doc.documentElement;
    let full = Math.max(width, root.scrollWidth, doc.body.scrollWidth);
    if (full > width + 1) {
      frame.style.width = `${full}px`;
      full = Math.max(full, root.scrollWidth);
    } else full = width;
    const scale = width / full;
    await shrinkPictures(doc, scale);
    const height = Math.ceil(Math.max(doc.body.getBoundingClientRect().bottom, root.getBoundingClientRect().height, doc.body.scrollHeight));

    const { words, links, solid } = measure(doc, view as Window & typeof globalThis);
    const move = <T extends Box>(b: T): T => ({
      ...b,
      x: b.x * scale,
      y: top + b.y * scale,
      w: b.w * scale,
      h: b.h * scale,
    });
    return {
      picture: await draw(root, full, height),
      top,
      height: height * scale,
      scale,
      words: words.map(move),
      links: links.map(move),
      solid: solid.map(move),
    };
  } finally {
    frame.remove();
  }
}

/** Settle every @media rule now, for this width: a picture has no screen to ask. */
function flattenMedia(doc: Document, view: Window) {
  const style = doc.querySelector<HTMLStyleElement>("style[data-email]");
  if (!style?.sheet) return;
  const walk = (rules: CSSRuleList): string =>
    [...rules]
      .map((r) => {
        if (!("conditionText" in r)) return r.cssText;
        const m = r as CSSMediaRule;
        return view.matchMedia(m.conditionText).matches ? walk(m.cssRules) : "";
      })
      .join("\n");
  style.textContent = walk(style.sheet.cssRules);
}

/** A 12-megapixel photo shown 300 pixels wide doesn't need all 12. */
async function shrinkPictures(doc: Document, scale: number) {
  for (const img of doc.images) {
    if (img.src.length < 400_000) continue;
    await img.decode().catch(() => {});
    const box = img.getBoundingClientRect();
    const w = Math.round(box.width * scale * SHARPNESS);
    const h = Math.round(box.height * scale * SHARPNESS);
    if (!w || !h || img.naturalWidth <= w * 1.2) continue;
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    c.getContext("2d")!.drawImage(img, 0, 0, w, h);
    // Pin the size first, because the new picture is smaller than the old.
    img.style.width = `${box.width}px`;
    img.style.height = `${box.height}px`;
    const png = /^data:image\/(?:png|gif|webp)/i.test(img.src);
    img.src = png ? c.toDataURL("image/png") : c.toDataURL("image/jpeg", 0.92);
    await img.decode().catch(() => {});
  }
}

function measure(doc: Document, view: Window) {
  const words: Word[] = [];
  const links: Link[] = [];
  const solid: Box[] = [];
  const box = (r: DOMRect): Box => ({ x: r.left, y: r.top, w: r.width, h: r.height });

  // Text the sender hid, such as the preview line many newsletters carry.
  const known = new Map<Element, boolean>();
  const hidden = (el: Element | null): boolean => {
    if (!el || el === doc.documentElement) return false;
    const had = known.get(el);
    if (had !== undefined) return had;
    const s = view.getComputedStyle(el);
    const r = el.getBoundingClientRect();
    const is =
      s.display === "none" ||
      s.opacity === "0" ||
      parseFloat(s.fontSize) < 1.5 ||
      (s.overflow !== "visible" && s.display !== "inline" && (r.width < 2 || r.height < 2)) ||
      hidden(el.parentElement);
    known.set(el, is);
    return is;
  };

  const walker = doc.createTreeWalker(doc.body, 4 /* text */);
  const range = doc.createRange();
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    if (!node.data.trim() || hidden(node.parentElement)) continue;
    if (view.getComputedStyle(node.parentElement!).visibility === "hidden") continue;
    for (const m of node.data.matchAll(/\S+/g)) {
      // The space after it too, so that copied words don't run together.
      const end = m.index + m[0].length;
      range.setStart(node, m.index);
      range.setEnd(node, end);
      const rects = [...range.getClientRects()].filter((r) => r.width > 0 && r.height > 0);
      if (!rects.length) continue;
      const pieces: [string, DOMRect][] = [];
      if (rects.length === 1) pieces.push([m[0], rects[0]]);
      else {
        // Broken across lines: place it a character at a time, then rejoin.
        let at = m.index;
        for (const c of m[0]) {
          range.setStart(node, at);
          range.setEnd(node, (at += c.length));
          const r = range.getBoundingClientRect();
          const last = pieces.at(-1);
          if (last && (r.width === 0 || Math.abs(r.top - last[1].top) < r.height / 2)) {
            last[0] += c;
            if (r.width) {
              const x = Math.min(last[1].left, r.left);
              const right = Math.max(last[1].right, r.right);
              last[1] = new DOMRect(x, last[1].top, right - x, last[1].height);
            }
          } else pieces.push([c, r]);
        }
      }
      for (const [i, [text, r]] of pieces.entries()) {
        const spaced = i === pieces.length - 1 && /\s/.test(node.data[end] ?? " ");
        words.push({ ...box(r), text: spaced ? text + " " : text });
        solid.push(box(r));
      }
    }
  }
  for (const img of doc.images) {
    const r = img.getBoundingClientRect();
    if (r.width && r.height) solid.push(box(r));
  }
  for (const a of doc.querySelectorAll<HTMLElement>("a[data-link]"))
    if (!hidden(a)) {
      const parts = [...a.querySelectorAll("img")].map((i) => i.getBoundingClientRect());
      for (const r of [...a.getClientRects(), ...parts])
        if (r.width > 1 && r.height > 1) links.push({ ...box(r), url: a.dataset.link! });
    }
  return { words, links, solid };
}

async function draw(root: HTMLElement, width: number, height: number): Promise<HTMLImageElement> {
  root.querySelectorAll("meta").forEach((m) => m.remove());
  // XML has no way to write half a surrogate pair, and a round trip through
  // UTF-8 replaces any that are there.
  const xml = new TextDecoder().decode(
    new TextEncoder().encode(new XMLSerializer().serializeToString(root)),
  );
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">` +
    `<foreignObject x="0" y="0" width="${width}" height="${height}">${xml}</foreignObject></svg>`;
  const picture = new Image(width, height);
  // A blob: address would be neater, but Safari and Chrome both refuse to let
  // a canvas be read once one of those has been drawn on it.
  picture.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
  try {
    await picture.decode();
  } catch {
    throw new EmailError(
      "DRAW_FAILED",
      "The browser couldn't draw this email, so it can't be saved as a PDF here.",
    );
  }
  return picture;
}

/** Where each page starts, moved up where needed so no line of text is cut. */
export function pageBreaks(solid: Box[], total: number, page: number): number[] {
  const boxes = solid.filter((b) => b.h < page * 0.6).sort((a, b) => a.y - b.y);
  const out = [0];
  for (;;) {
    const from = out.at(-1)!;
    let to = from + page;
    if (to >= total - 1) return out;
    for (let moved = true; moved; ) {
      moved = false;
      for (const b of boxes) {
        if (b.y >= to) break;
        if (b.y > from && b.y < to - 0.5 && b.y + b.h > to + 0.5) {
          to = b.y;
          moved = true;
        }
      }
    }
    // Columns of overlapping things can push it a long way up. Cut instead.
    if (to < from + page * 0.4) to = from + page;
    out.push(Math.floor(to));
  }
}

// ---- Writing the PDF -----------------------------------------------------------

/**
 * A page as 256 colours or fewer when that does it justice, as it does for most
 * text, or else a JPEG.
 *
 * The colours that cover real areas are kept exactly. The thousands of in-between
 * shades on the edges of letters are rounded, which can't be seen and makes the
 * file about half the size.
 */
async function pageImage(pdf: PDFDocument, g: CanvasRenderingContext2D): Promise<PDFRef> {
  const { width, height } = g.canvas;
  const px = new Uint32Array(g.getImageData(0, 0, width, height).data.buffer);
  const seen = new Map<number, number>();
  for (let i = 0; i < px.length && seen.size < 20000; ) {
    const c = px[i];
    const from = i;
    while (i < px.length && px[i] === c) i++;
    seen.set(c, (seen.get(c) ?? 0) + i - from);
  }
  const round = (v: number) => Math.round((v & 255) / 17) * 17;
  const index = new Map<number, number>();
  const toIndex = new Map<number, number>();
  for (const [c, n] of seen) {
    const kept =
      n > px.length / 1000
        ? c
        : ((255 << 24) | (round(c >> 16) << 16) | (round(c >> 8) << 8) | round(c)) >>> 0;
    if (!index.has(kept)) index.set(kept, index.size);
    toIndex.set(c, index.get(kept)!);
  }
  if (seen.size >= 20000 || index.size > 256 || typeof CompressionStream === "undefined") {
    const blob = await new Promise<Blob | null>((r) => g.canvas.toBlob(r, "image/jpeg", 0.92));
    if (!blob) throw new EmailError("NO_MEMORY", "The browser ran out of memory while drawing the pages.");
    const jpg = await pdf.embedJpg(await blob.arrayBuffer());
    return jpg.ref;
  }
  const out = new Uint8Array(px.length);
  let last = -1;
  let lastIndex = 0;
  for (let i = 0; i < px.length; i++) {
    if (px[i] !== last) {
      last = px[i];
      lastIndex = toIndex.get(last)!;
    }
    out[i] = lastIndex;
  }
  const packed = new Uint8Array(
    await new Response(new Blob([out]).stream().pipeThrough(new CompressionStream("deflate"))).arrayBuffer(),
  );
  const palette = [...index.keys()]
    .map((c) => [c & 255, (c >> 8) & 255, (c >> 16) & 255].map((v) => v.toString(16).padStart(2, "0")).join(""))
    .join("");
  const dict = pdf.context.obj({
    Type: "XObject",
    Subtype: "Image",
    Width: width,
    Height: height,
    ColorSpace: ["Indexed", "DeviceRGB", index.size - 1, PDFHexString.of(palette)],
    BitsPerComponent: 8,
    Filter: "FlateDecode",
    Length: packed.length,
  });
  return pdf.context.register(PDFRawStream.of(dict, packed));
}

/** A font with one blank glyph, made by scripts/blank-font.mjs. */
const BLANK_FONT =
  "AAEAAAAJAIAAAwAQY21hcAAMACYAAACcAAAALGdseWYAAAAAAAAAyAAAAARoZWFkYQtDPQAAAMwAAAA2aGhlYQMiAS4AAAEEAAAAJGhtdHgB9AAAAAABKAAAAAZsb2NhAAAAAAAAATAAAAAGbWF4cAADAAIAAAE4AAAAIG5hbWUABgAAAAABWAAAAAZwb3N0AAMAAAAAAWAAAAAgAAAAAQADAAEAAAAMAAQAGAAAAAIAAgAAAAD//wAA//8AAQAAAAAAAAAAAAAAAAAAAAEAAAABAAAAAAAAXw889QADA+gAAAAAAAAAAAAAAAAAAAAAAAD/OAH0AyAAAAAIAAIAAAAAAAAAAQAAAyD/OAAAAfQAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAEB9AAAAAAAAAAAAAAAAAAAAAEAAAACAAAAAAAAAAAAAgAAAAAAAAAAAAAAAAAAAAAAAAAAAAYAAAADAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

/** Right-to-left scripts. PDF keeps their letters in the order they appear. */
const RTL = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc]/;

/**
 * Text that takes up space but paints nothing.
 *
 * Every character uses the same blank glyph, and a table in the font says which
 * letter each one stands for. So any script or emoji works without embedding a
 * real font. (A Type 3 font would be simpler, but Apple's reader finds no text
 * in one.)
 */
class HiddenText {
  private codes = new Map<string, number>();
  private ref: PDFRef;
  constructor(private pdf: PDFDocument) {
    this.ref = pdf.context.nextRef();
  }

  draw(words: Word[]): string {
    const ops = ["BT 3 Tr"];
    for (const w of words) {
      let chars = [...w.text];
      const rtl = RTL.test(w.text);
      if (rtl) chars = chars.reverse();
      // Every glyph is half as wide as the text is high; stretch to fit.
      const letters = chars.filter((c) => c !== " ").length || 1;
      const stretch = (w.w / (letters * w.h * 0.5)) * 100;
      const hex = chars.map((c) => {
        let n = this.codes.get(c);
        if (!n) this.codes.set(c, (n = this.codes.size + 1));
        return n.toString(16).padStart(4, "0");
      });
      // The space after a right-to-left word is on its left.
      const x = rtl && chars[0] === " " ? w.x - w.w / letters : w.x;
      ops.push(
        `/F0 ${w.h.toFixed(2)} Tf ${stretch.toFixed(2)} Tz 1 0 0 1 ${x.toFixed(2)} ${(w.y + w.h * 0.2).toFixed(2)} Tm <${hex.join("")}> Tj`,
      );
    }
    ops.push("ET");
    return ops.join("\n");
  }

  resources() {
    return { F0: this.ref };
  }

  finish() {
    const { context } = this.pdf;
    const stream = (s: string | Uint8Array) => context.register(context.flateStream(s));
    const chars = [...this.codes.keys()];
    const utf16 = (s: string) =>
      Array.from({ length: s.length }, (_, i) => s.charCodeAt(i).toString(16).padStart(4, "0")).join("");
    const lines = chars.map((c, i) => `<${(i + 1).toString(16).padStart(4, "0")}> <${utf16(c)}>`);
    const blocks: string[] = [];
    for (let i = 0; i < lines.length; i += 100) {
      const some = lines.slice(i, i + 100);
      blocks.push(`${some.length} beginbfchar\n${some.join("\n")}\nendbfchar`);
    }
    const meaning = `/CIDInit /ProcSet findresource begin
12 dict begin
begincmap
/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def
/CMapName /Adobe-Identity-UCS def
/CMapType 2 def
1 begincodespacerange
<0000> <ffff>
endcodespacerange
${blocks.join("\n")}
endcmap
CMapName currentdict /CMap defineresource pop
end
end`;
    // Which glyph each code draws: always number 1, the blank.
    const glyphs = new Uint8Array(2 * (chars.length + 1));
    for (let i = 1; i <= chars.length; i++) glyphs[2 * i + 1] = 1;
    const font = Uint8Array.from(atob(BLANK_FONT), (c) => c.charCodeAt(0));

    const descriptor = context.register(
      context.obj({
        Type: "FontDescriptor",
        FontName: "Blank",
        Flags: 4,
        FontBBox: [0, -200, 500, 800],
        ItalicAngle: 0,
        Ascent: 800,
        Descent: -200,
        CapHeight: 800,
        StemV: 80,
        FontFile2: context.register(context.flateStream(font, { Length1: font.length })),
      }),
    );
    const cid = context.register(
      context.obj({
        Type: "Font",
        Subtype: "CIDFontType2",
        BaseFont: "Blank",
        CIDSystemInfo: {
          Registry: PDFString.of("Adobe"),
          Ordering: PDFString.of("Identity"),
          Supplement: 0,
        },
        DW: 500,
        CIDToGIDMap: stream(glyphs),
        FontDescriptor: descriptor,
      }),
    );
    context.assign(
      this.ref,
      context.obj({
        Type: "Font",
        Subtype: "Type0",
        BaseFont: "Blank",
        Encoding: "Identity-H",
        DescendantFonts: [cid],
        ToUnicode: stream(meaning),
      }),
    );
  }
}
