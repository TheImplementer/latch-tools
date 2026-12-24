// -----------------------------------------------------------------------
// Getting the pictures out of a PDF.
//
// Two steps. findImages() walks what each page draws and lists the pictures it
// uses. extractImages() turns each one into a file.
//
//   JPG photos   A PDF stores a JPG byte for byte, so the stored data is saved
//                as it is and nothing is compressed a second time. The header
//                may gain two things the PDF kept outside the picture: its
//                colour profile, and which way up the page shows it.
//   the rest     Raw pixels, fax and JPEG 2000 data, CMYK, anything with
//                transparency. Each goes alone onto a page exactly its own
//                size in a scratch PDF, which pdf.js draws one to one onto a
//                canvas. That gets every colour space and mask right without
//                a second decoder, and the result is saved as PNG.
//
// Walking the drawing instructions, rather than listing the image objects in
// the file, is what gives the page numbers, finds inline pictures, tells which
// way up a picture is, and leaves out leftovers no page shows.
//
// No UI in here. The widget is ./extractImages.
// -----------------------------------------------------------------------

import type { PDFContext, PDFDict, PDFDocument, PDFName, PDFObject, PDFRawStream } from "pdf-lib";
import { jpegSegments } from "./jpegSegments";
import { loadPart } from "./loadPart";

type Lib = typeof import("pdf-lib");
/** x' = ax + cy + e, y' = bx + dy + f, as PDF writes it. */
type Matrix = [number, number, number, number, number, number];

export interface FoundImage {
  /** Every page that shows it, first one first. Counted from 1. */
  pages: number[];
  stream: PDFRawStream;
  /** How the first page places it: only the direction of each axis is used. */
  matrix: Matrix;
}

export interface Found {
  images: FoundImage[];
  pageCount: number;
  /** Pages whose drawing instructions couldn't be read. */
  unreadable: number[];
  /** There were more pictures than MAX_IMAGES. */
  cutShort: boolean;
  lib: Lib;
  doc: PDFDocument;
}

export type ImageFormat = "stored" | "jpg";

export interface ExtractedImage {
  pages: number[];
  /** As a person sees it, so a sideways scan has these swapped. */
  width: number;
  height: number;
  type: "jpg" | "png";
  blob: Blob;
  thumb: Blob;
  /** Saved smaller than it is stored, because the browser couldn't draw it. */
  reduced: boolean;
}

export const MAX_IMAGES = 2000;
/** How much picture data goes into one scratch PDF. */
const BATCH_BYTES = 24 * 1024 * 1024;
const BATCH_COUNT = 40;
const THUMB_PX = 260;
const JPEG_QUALITY = 0.92;

const multiply = (m: Matrix, n: Matrix): Matrix => [
  m[0] * n[0] + m[1] * n[2],
  m[0] * n[1] + m[1] * n[3],
  m[2] * n[0] + m[3] * n[2],
  m[2] * n[1] + m[3] * n[3],
  m[4] * n[0] + m[5] * n[2] + n[4],
  m[4] * n[1] + m[5] * n[3] + n[5],
];

// ---- Reading drawing instructions -------------------------------------------

type Token =
  | { op: string; args: (number | string | null)[] }
  | { inline: Map<string, string>; data: Uint8Array };

const SPACE = new Uint8Array(256);
for (const c of [0, 9, 10, 12, 13, 32]) SPACE[c] = 1;
/** Bytes that end a name, number or operator. */
const DELIM = new Uint8Array(256);
for (const c of "()<>[]{}/%") DELIM[c.charCodeAt(0)] = 1;

const latin1 = (b: Uint8Array, from: number, to: number) => {
  let s = "";
  for (let i = from; i < to; i++) s += String.fromCharCode(b[i]);
  return s;
};

/** The end of the string, array or dictionary, or name or number, at `i`. */
function skipValue(b: Uint8Array, i: number): number {
  const c = b[i];
  if (c === 0x28) {
    let depth = 0;
    for (; i < b.length; i++) {
      if (b[i] === 0x5c) i++;
      else if (b[i] === 0x28) depth++;
      else if (b[i] === 0x29 && --depth === 0) return i + 1;
    }
    return i;
  }
  const nested = c === 0x5b || (c === 0x3c && b[i + 1] === 0x3c);
  if (nested) {
    i += c === 0x5b ? 1 : 2;
    while (i < b.length) {
      if (SPACE[b[i]]) i++;
      else if (c === 0x5b && b[i] === 0x5d) return i + 1;
      else if (c === 0x3c && b[i] === 0x3e && b[i + 1] === 0x3e) return i + 2;
      else i = skipValue(b, i);
    }
    return i;
  }
  if (c === 0x3c) {
    while (i < b.length && b[i] !== 0x3e) i++;
    return i + 1;
  }
  if (c === 0x25) {
    while (i < b.length && b[i] !== 10 && b[i] !== 13) i++;
    return i;
  }
  i++;
  // A stray closing bracket is one byte on its own.
  if (DELIM[c] && c !== 0x2f) return i;
  while (i < b.length && !SPACE[b[i]] && !DELIM[b[i]]) i++;
  return i;
}

/**
 * Where an inline picture's data ends. It has no length, only an EI after it,
 * and the letters EI also turn up inside picture data. So the EI has to stand
 * alone and be followed by something that reads like drawing instructions.
 */
function endOfInline(b: Uint8Array, from: number): number {
  for (let i = from; i + 1 < b.length; i++) {
    if (b[i] !== 0x45 || b[i + 1] !== 0x49) continue;
    if (i > from && !SPACE[b[i - 1]] && b[i - 1] !== 0x3e) continue;
    if (i + 2 < b.length && !SPACE[b[i + 2]]) continue;
    let ok = true;
    for (let j = i + 2; j < Math.min(b.length, i + 14); j++)
      if ((b[j] < 32 && !SPACE[b[j]]) || b[j] === 0 || b[j] > 126) ok = false;
    if (ok) return i;
  }
  return b.length;
}

export function* drawing(b: Uint8Array): Generator<Token> {
  let args: (number | string | null)[] = [];
  let i = 0;
  while (i < b.length) {
    const c = b[i];
    if (SPACE[c]) {
      i++;
      continue;
    }
    const end = skipValue(b, i);
    if (c === 0x25) {
      // A comment.
    } else if (c === 0x2f) args.push(latin1(b, i, end));
    else if ((c >= 0x30 && c <= 0x39) || c === 0x2d || c === 0x2e || c === 0x2b)
      args.push(parseFloat(latin1(b, i, end)) || 0);
    else if (DELIM[c]) args.push(null);
    else {
      const op = latin1(b, i, end);
      if (op === "BI") {
        const dict = new Map<string, string>();
        let at = end;
        let key = "";
        while (at < b.length) {
          if (SPACE[b[at]]) {
            at++;
            continue;
          }
          const stop = skipValue(b, at);
          const text = latin1(b, at, stop);
          at = stop;
          if (text === "ID") break;
          if (b[stop - text.length] === 0x25) continue;
          if (key) {
            dict.set(key, text);
            key = "";
          } else key = text.slice(1);
        }
        at++; // The one space after ID.
        const stop = endOfInline(b, at);
        yield { inline: dict, data: b.subarray(at, stop) };
        i = stop + 2;
        args = [];
        continue;
      }
      yield { op, args };
      args = [];
    }
    i = end;
  }
}

// ---- Finding the pictures -----------------------------------------------------

/** Inline pictures may use short names. These are the long ones. */
const LONG_KEYS: Record<string, string> = {
  BPC: "BitsPerComponent", CS: "ColorSpace", D: "Decode", DP: "DecodeParms",
  F: "Filter", H: "Height", IM: "ImageMask", W: "Width",
};
const LONG_VALUES: Record<string, string> = {
  G: "DeviceGray", RGB: "DeviceRGB", CMYK: "DeviceCMYK", I: "Indexed",
  AHx: "ASCIIHexDecode", A85: "ASCII85Decode", LZW: "LZWDecode",
  Fl: "FlateDecode", RL: "RunLengthDecode", CCF: "CCITTFaxDecode", DCT: "DCTDecode",
};

/** The entries that decide how a picture looks. The rest can lead anywhere. */
const IMAGE_KEYS = [
  "Width", "Height", "BitsPerComponent", "ColorSpace", "Decode", "DecodeParms",
  "Filter", "ImageMask", "SMaskInData", "Matte",
];

const N = (lib: Lib, s: string) => lib.PDFName.of(s);

function lookup(ctx: PDFContext, o: PDFObject | undefined): PDFObject | undefined {
  try {
    return o ? ctx.lookup(o) : undefined;
  } catch {
    return undefined;
  }
}

function number(lib: Lib, dict: PDFDict, key: string): number {
  const v = lookup(dict.context, dict.get(N(lib, key)));
  return v instanceof lib.PDFNumber ? v.asNumber() : 0;
}

function matrixOf(lib: Lib, dict: PDFDict): Matrix {
  const a = lookup(dict.context, dict.get(N(lib, "Matrix")));
  if (!(a instanceof lib.PDFArray) || a.size() !== 6) return [1, 0, 0, 1, 0, 0];
  return a.asArray().map((v) => {
    const n = lookup(dict.context, v);
    return n instanceof lib.PDFNumber ? n.asNumber() : 0;
  }) as Matrix;
}

function subDict(lib: Lib, dict: PDFDict | undefined, key: string): PDFDict | undefined {
  const v = dict && lookup(dict.context, dict.get(N(lib, key)));
  return v instanceof lib.PDFDict ? v : undefined;
}

/** Turn an inline picture into an ordinary image object. */
function inlineStream(
  lib: Lib,
  ctx: PDFContext,
  dict: Map<string, string>,
  data: Uint8Array,
  resources: PDFDict | undefined,
): PDFRawStream | null {
  const source = [...dict]
    .map(([k, v]) => {
      const long = v.replace(/\/(\w+)/g, (all, n: string) =>
        LONG_VALUES[n] ? `/${LONG_VALUES[n]}` : all,
      );
      return `/${LONG_KEYS[k] ?? k} ${long}`;
    })
    .join(" ");
  try {
    const bytes = Uint8Array.from(`<<${source}>> `, (c) => c.charCodeAt(0));
    const out = lib.PDFObjectParser.forBytes(bytes, ctx).parseObject() as PDFDict;
    // A colour space may be a name the page defines.
    const cs = out.get(N(lib, "ColorSpace"));
    const named = cs instanceof lib.PDFName && subDict(lib, resources, "ColorSpace")?.get(cs);
    if (named) out.set(N(lib, "ColorSpace"), named);
    return lib.PDFRawStream.of(out, data.slice());
  } catch {
    return null;
  }
}

async function load(lib: Lib, bytes: Uint8Array): Promise<PDFDocument> {
  const open = async (b: Uint8Array) => {
    const doc = await lib.PDFDocument.load(b, { updateMetadata: false });
    doc.getPages();
    return doc;
  };
  try {
    return await open(bytes);
  } catch {
    // Damaged in a way pdf-lib won't have. qpdf rebuilds what it can.
    const { decryptPdf } = await loadPart(() => import("./qpdf"));
    return open(await decryptPdf(bytes, ""));
  }
}

/** Every picture the pages draw, in reading order. `bytes` must be decrypted. */
export async function findImages(bytes: Uint8Array): Promise<Found> {
  const lib = await loadPart(() => import("pdf-lib"));
  const doc = await load(lib, bytes);
  const ctx = doc.context;
  const images: FoundImage[] = [];
  const byStream = new Map<PDFObject, FoundImage>();
  /**
   * Inline pictures by what is in them. A hatched area can be the same few
   * pixels drawn thousands of times, each one written out in full.
   */
  const inline = new Map<string, PDFRawStream>();
  const unreadable: number[] = [];
  let cutShort = false;

  const contentOf = (o: PDFObject | undefined): Uint8Array => {
    const v = lookup(ctx, o);
    const parts = v instanceof lib.PDFArray ? v.asArray().map((x) => lookup(ctx, x)) : [v];
    const chunks = parts
      // An empty stream is legal, and has nothing in it to decode.
      .filter((p): p is PDFRawStream => p instanceof lib.PDFRawStream && !!p.getContents().length)
      .map((p) => lib.decodePDFRawStream(p).decode());
    const out = new Uint8Array(chunks.reduce((n, c) => n + c.length + 1, 0)).fill(10);
    let at = 0;
    for (const c of chunks) {
      out.set(c, at);
      at += c.length + 1;
    }
    return out;
  };

  const pages = doc.getPages();
  for (let p = 0; p < pages.length; p++) {
    const page = p + 1;
    const node = pages[p].node;
    /** Forms and patterns already walked on this page. */
    const walked = new Set<PDFObject>();
    let broken = false;

    const add = (stream: PDFRawStream, matrix: Matrix) => {
      const known = byStream.get(stream);
      if (known) {
        if (known.pages[known.pages.length - 1] !== page) known.pages.push(page);
        return;
      }
      if (images.length >= MAX_IMAGES) {
        cutShort = true;
        return;
      }
      const image = { pages: [page], stream, matrix };
      byStream.set(stream, image);
      images.push(image);
    };

    const walk = (content: PDFObject | undefined, resources: PDFDict | undefined, base: Matrix) => {
      let bytes: Uint8Array;
      try {
        bytes = contentOf(content);
      } catch {
        broken = true;
        return;
      }
      let m = base;
      const saved: Matrix[] = [];

      const nested = (stream: PDFObject | undefined, from: Matrix) => {
        if (!(stream instanceof lib.PDFRawStream) || walked.has(stream)) return;
        walked.add(stream);
        const own = subDict(lib, stream.dict, "Resources") ?? resources;
        walk(stream, own, multiply(matrixOf(lib, stream.dict), from));
      };

      for (const t of drawing(bytes)) {
        if ("inline" in t) {
          const small = t.data.length <= 65536;
          const key = small ? `${[...t.inline]} ${latin1(t.data, 0, t.data.length)}` : "";
          const s = inline.get(key) ?? inlineStream(lib, ctx, t.inline, t.data, resources);
          if (!s) continue;
          if (small) inline.set(key, s);
          add(s, m);
          continue;
        }
        const { op, args } = t;
        if (op === "q") saved.push(m);
        else if (op === "Q") m = saved.pop() ?? m;
        else if (op === "cm") {
          const v = args.slice(-6);
          if (v.length === 6) m = multiply(v.map((x) => Number(x) || 0) as Matrix, m);
        } else if (op === "Do" || op === "scn" || op === "SCN") {
          const name = args[args.length - 1];
          if (typeof name !== "string") continue;
          const key = lib.PDFName.of(name.slice(1));
          const kind = op === "Do" ? "XObject" : "Pattern";
          const target = lookup(ctx, subDict(lib, resources, kind)?.get(key));
          if (!(target instanceof lib.PDFRawStream)) continue;
          const isImage =
            op === "Do" && lookup(ctx, target.dict.get(N(lib, "Subtype"))) === N(lib, "Image");
          if (isImage) add(target, m);
          else nested(target, op === "Do" ? m : base);
        }
      }
    };

    let resources: PDFDict | undefined;
    try {
      resources = node.Resources();
    } catch {
      resources = undefined;
    }
    let turn = 0;
    try {
      turn = pages[p].getRotation().angle;
    } catch {
      /* a /Rotate that isn't a number counts as none */
    }
    let upright: Matrix = [1, 0, 0, 1, 0, 0];
    for (let r = ((turn % 360) + 360) % 360; r >= 90; r -= 90)
      upright = multiply(upright, [0, -1, 1, 0, 0, 0]);

    walk(node.get(N(lib, "Contents")), resources, upright);

    // Stamps and drawn signatures sit on top of the page as annotations.
    const annots = lookup(ctx, node.get(N(lib, "Annots")));
    if (annots instanceof lib.PDFArray)
      for (const ref of annots.asArray()) {
        const annot = lookup(ctx, ref);
        if (!(annot instanceof lib.PDFDict)) continue;
        const look = lookup(ctx, subDict(lib, annot, "AP")?.get(N(lib, "N")));
        if (!(look instanceof lib.PDFRawStream) || walked.has(look)) continue;
        walked.add(look);
        const from = multiply(matrixOf(lib, look.dict), upright);
        walk(look, subDict(lib, look.dict, "Resources"), from);
      }

    if (broken) unreadable.push(page);
    // Let the page repaint now and then on a long document.
    if (p % 20 === 19) await new Promise((r) => setTimeout(r));
  }
  return { images, pageCount: pages.length, unreadable, cutShort, lib, doc };
}

// ---- Which way up -------------------------------------------------------------

interface Placing {
  /** The picture lies on its side. */
  swapped: boolean;
  /** Its own rightward and upward directions run backwards. */
  back: boolean;
  down: boolean;
  /** The same thing as an Exif orientation, 1 to 8. */
  exif: number;
}

export function placing([a, b, c, d]: Matrix): Placing {
  const swapped = Math.abs(b) + Math.abs(c) > Math.abs(a) + Math.abs(d);
  if (!swapped) {
    const back = a < 0;
    const down = d < 0;
    return { swapped, back, down, exif: back ? (down ? 3 : 2) : down ? 4 : 1 };
  }
  const back = b < 0;
  const down = c < 0;
  return { swapped, back, down, exif: back ? (down ? 5 : 6) : down ? 8 : 7 };
}

// ---- JPGs, as stored ------------------------------------------------------------

function filters(lib: Lib, dict: PDFDict): string[] {
  const f = lookup(dict.context, dict.get(N(lib, "Filter")));
  const all = f instanceof lib.PDFArray ? f.asArray().map((x) => lookup(dict.context, x)) : [f];
  return all.filter((x): x is PDFName => x instanceof lib.PDFName).map((x) => x.decodeText());
}

/** The JPG data with any outer packing undone, or null if it isn't a JPG. */
function jpegData(lib: Lib, stream: PDFRawStream): Uint8Array | null {
  const names = filters(lib, stream.dict);
  const last = names.pop();
  if (last !== "DCTDecode" && last !== "DCT") return null;
  if (!names.length) return stream.getContents();
  const dict = stream.dict.context.obj({});
  dict.set(N(lib, "Filter"), stream.dict.context.obj(names));
  try {
    return lib.decodePDFRawStream(lib.PDFRawStream.of(dict, stream.getContents())).decode();
  } catch {
    return null;
  }
}

const isDefaultDecode = (v: number[]) => v.every((x, i) => x === i % 2);

/**
 * The colour profile the PDF gives a picture: none, its bytes, or false when
 * the colours need more than a profile to come out right.
 */
function profileFor(lib: Lib, dict: PDFDict, channels: number): Uint8Array | null | false {
  const ctx = dict.context;
  let cs = lookup(ctx, dict.get(N(lib, "ColorSpace")));
  // Missing is legal nowhere but common, and readers then go by the JPG.
  if (!cs) return null;
  let rest: PDFObject | undefined;
  if (cs instanceof lib.PDFArray) {
    rest = lookup(ctx, cs.size() > 1 ? cs.get(1) : undefined);
    cs = lookup(ctx, cs.get(0));
  }
  const name = cs instanceof lib.PDFName ? cs.decodeText() : "";
  if (name === "DeviceGray" || name === "CalGray") return channels === 1 ? null : false;
  if (name === "DeviceRGB" || name === "CalRGB") return channels === 3 ? null : false;
  if (name !== "ICCBased" || !(rest instanceof lib.PDFRawStream)) return false;
  if (number(lib, rest.dict, "N") !== channels) return false;
  try {
    const icc = lib.decodePDFRawStream(rest).decode();
    // sRGB is what a picture without a profile is taken for anyway. The name
    // is in the description, as plain or as two-byte text.
    const text = latin1(icc, 0, Math.min(icc.length, 4096)).replace(/\0/g, "");
    const usable = latin1(icc, 36, 40) === "acsp" && icc.length < 4 * 1024 * 1024;
    return usable && !text.includes("sRGB") ? icc : null;
  } catch {
    return null;
  }
}

function segment(marker: number, sig: string, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(4 + sig.length + body.length);
  const len = out.length - 2;
  out.set([0xff, marker, len >> 8, len & 255]);
  for (let i = 0; i < sig.length; i++) out[4 + i] = sig.charCodeAt(i);
  out.set(body, 4 + sig.length);
  return out;
}

/** Say which way up a JPG goes, in its Exif header, without touching the picture. */
export function setOrientation(jpeg: Uint8Array, value: number): Uint8Array {
  const segs = jpegSegments(jpeg) ?? [];
  for (const s of segs) {
    if (s.marker !== 0xe1 || latin1(jpeg, s.at + 4, s.at + 10) !== "Exif\0\0") continue;
    const at = s.at + 10;
    const view = new DataView(jpeg.buffer, jpeg.byteOffset + at, s.end - at);
    try {
      const little = view.getUint16(0) === 0x4949;
      const ifd = view.getUint32(4, little);
      for (let i = 0, n = view.getUint16(ifd, little); i < n; i++) {
        const entry = ifd + 2 + i * 12;
        if (view.getUint16(entry, little) !== 0x0112) continue;
        if (view.getUint16(entry + 8, little) === value) return jpeg;
        const out = jpeg.slice();
        new DataView(out.buffer, at).setUint16(entry + 8, value, little);
        return out;
      }
    } catch {
      /* a damaged Exif block: the new one below goes in front of it */
    }
    break;
  }
  if (value === 1) return jpeg;
  // One entry: Orientation, a single short.
  const exif = Uint8Array.from([
    0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, 1, 0x12, 0, 3, 0, 0, 0, 1, 0, value, 0, 0, 0, 0, 0, 0,
  ]);
  return insert(jpeg, [segment(0xe1, "Exif\0\0", exif)]);
}

/** Put header segments in, after the JFIF one if there is one. */
function insert(jpeg: Uint8Array, extra: Uint8Array[]): Uint8Array {
  const first = jpegSegments(jpeg)?.[0];
  const at = first?.marker === 0xe0 ? first.end : 2;
  const out = new Uint8Array(jpeg.length + extra.reduce((n, s) => n + s.length, 0));
  out.set(jpeg.subarray(0, at));
  let to = at;
  for (const s of extra) {
    out.set(s, to);
    to += s.length;
  }
  out.set(jpeg.subarray(at), to);
  return out;
}

function addProfile(jpeg: Uint8Array, icc: Uint8Array): Uint8Array {
  const has = jpegSegments(jpeg)?.some(
    (s) => s.marker === 0xe2 && latin1(jpeg, s.at + 4, s.at + 15) === "ICC_PROFILE",
  );
  if (has) return jpeg;
  const room = 65519;
  const count = Math.ceil(icc.length / room);
  return insert(
    jpeg,
    Array.from({ length: count }, (_, i) =>
      segment(
        0xe2,
        `ICC_PROFILE\0${String.fromCharCode(i + 1, count)}`,
        icc.subarray(i * room, (i + 1) * room),
      ),
    ),
  );
}

/** The stored JPG, if any program would show it with the colours the PDF does. */
export function storedJpeg(lib: Lib, image: FoundImage): Uint8Array | null {
  const { dict } = image.stream;
  const ctx = dict.context;
  const data = jpegData(lib, image.stream);
  const segs = data && jpegSegments(data);
  if (!data || !segs) return null;
  // SOF0 to SOF2: baseline and progressive, the kinds everything can open.
  const frame = segs.find((s) => s.marker >= 0xc0 && s.marker <= 0xc2);
  if (!frame || data[frame.at + 4] !== 8) return null;
  const channels = data[frame.at + 9];
  if (channels !== 1 && channels !== 3) return null;

  const decode = lookup(ctx, dict.get(N(lib, "Decode")));
  if (decode instanceof lib.PDFArray) {
    const v = decode.asArray().map((x) => {
      const n = lookup(ctx, x);
      return n instanceof lib.PDFNumber ? n.asNumber() : -1;
    });
    if (!isDefaultDecode(v)) return null;
  }
  // The PDF can say the channels are plain RGB where the JPG doesn't.
  let parms = lookup(ctx, dict.get(N(lib, "DecodeParms")));
  if (parms instanceof lib.PDFArray) parms = lookup(ctx, parms.get(parms.size() - 1));
  const transform =
    parms instanceof lib.PDFDict && lookup(ctx, parms.get(N(lib, "ColorTransform")));
  const adobe = segs.some((s) => s.marker === 0xee);
  if (channels === 3 && !adobe && transform instanceof lib.PDFNumber && !transform.asNumber())
    return null;

  const profile = profileFor(lib, dict, channels);
  if (profile === false) return null;
  const turned = setOrientation(data, placing(image.matrix).exif);
  return profile ? addProfile(turned, profile) : turned;
}

// ---- Everything else, drawn by pdf.js -------------------------------------------

/** A copy of a picture with only the entries that decide how it looks. */
function bare(lib: Lib, stream: PDFRawStream): PDFRawStream {
  const dict = stream.dict.context.obj({});
  dict.set(N(lib, "Type"), N(lib, "XObject"));
  dict.set(N(lib, "Subtype"), N(lib, "Image"));
  for (const k of IMAGE_KEYS) {
    const v = stream.dict.get(N(lib, k));
    if (v) dict.set(N(lib, k), v);
  }
  return lib.PDFRawStream.of(dict, stream.getContents());
}

function maskOf(lib: Lib, stream: PDFRawStream, key: string): PDFObject | undefined {
  return lookup(stream.dict.context, stream.dict.get(N(lib, key)));
}

const hasMask = (lib: Lib, s: PDFRawStream) => !!(maskOf(lib, s, "SMask") || maskOf(lib, s, "Mask"));

const isStencil = (lib: Lib, s: PDFRawStream) =>
  lookup(s.dict.context, s.dict.get(N(lib, "ImageMask"))) === lib.PDFBool.True;

/** One page per picture, each exactly the picture's size in pixels. */
async function scratchPdf({ lib, doc }: Found, batch: FoundImage[]): Promise<Uint8Array> {
  const out = await lib.PDFDocument.create();
  const copier = lib.PDFObjectCopier.for(doc.context, out.context);
  for (const image of batch) {
    const copy = copier.copy(bare(lib, image.stream));
    // A soft mask is often finer than the picture: a one-pixel black square
    // with a detailed mask is how many programs store a logo or a shadow.
    let w = number(lib, image.stream.dict, "Width");
    let h = number(lib, image.stream.dict, "Height");
    for (const key of ["SMask", "Mask"]) {
      const mask = maskOf(lib, image.stream, key);
      if (mask instanceof lib.PDFRawStream) {
        copy.dict.set(N(lib, key), out.context.register(copier.copy(bare(lib, mask))));
        w = Math.max(w, number(lib, mask.dict, "Width"));
        h = Math.max(h, number(lib, mask.dict, "Height"));
      } else if (mask instanceof lib.PDFArray) copy.dict.set(N(lib, key), copier.copy(mask));
    }
    w = Math.max(1, w);
    h = Math.max(1, h);
    const { swapped, back, down } = placing(image.matrix);
    const [pw, ph] = swapped ? [h, w] : [w, h];
    const x = back ? -1 : 1;
    const y = down ? -1 : 1;
    const m = swapped
      ? [0, x * w, y * h, 0, down ? h : 0, back ? w : 0]
      : [x * w, 0, 0, y * h, back ? w : 0, down ? h : 0];
    const page = out.addPage([pw, ph]);
    page.node.set(
      N(lib, "Resources"),
      out.context.obj({ XObject: { Im: out.context.register(copy) } }),
    );
    page.node.set(
      N(lib, "Contents"),
      out.context.register(out.context.stream(`q ${m.join(" ")} cm /Im Do Q`)),
    );
  }
  return out.save({ useObjectStreams: false });
}

/**
 * A canvas of this size, or a smaller one if the browser can't manage it. Past
 * its limit a canvas doesn't fail, it just stays blank, so try the far corner.
 */
function canvasFor(w: number, h: number) {
  for (let scale = 1; ; scale /= 2) {
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(w * scale));
    canvas.height = Math.max(1, Math.round(h * scale));
    const ctx = canvas.getContext("2d");
    if (canvas.width * canvas.height < 16e6 && ctx) return { canvas, ctx, scale };
    try {
      ctx!.fillRect(canvas.width - 1, canvas.height - 1, 1, 1);
      if (ctx!.getImageData(canvas.width - 1, canvas.height - 1, 1, 1).data[3]) {
        ctx!.clearRect(0, 0, canvas.width, canvas.height);
        return { canvas, ctx: ctx!, scale };
      }
    } catch {
      /* too big: try half */
    }
    canvas.width = canvas.height = 0;
  }
}

function isOpaque(ctx: CanvasRenderingContext2D): boolean {
  const { width, height } = ctx.canvas;
  for (let y = 0; y < height; y += 256) {
    const { data } = ctx.getImageData(0, y, width, Math.min(256, height - y));
    for (let i = 3; i < data.length; i += 4) if (data[i] !== 255) return false;
  }
  return true;
}

function toBlob(canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob> {
  return new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("encode failed"))), type, quality),
  );
}

let crcTable: Uint32Array | null = null;
function crc32(parts: Uint8Array[]): number {
  crcTable ??= Uint32Array.from({ length: 256 }, (_, n) => {
    for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
    return n;
  });
  let c = ~0;
  for (const p of parts) for (let i = 0; i < p.length; i++) c = crcTable[(c ^ p[i]) & 255] ^ (c >>> 8);
  return ~c >>> 0;
}

/**
 * A PNG with one bit per pixel, or null if the canvas holds anything but pure
 * black and white. A canvas can only write 32 bits per pixel, which makes a
 * scanned page several times bigger than it needs to be.
 */
async function blackAndWhitePng(ctx: CanvasRenderingContext2D): Promise<Blob | null> {
  if (typeof CompressionStream === "undefined") return null;
  const { width, height } = ctx.canvas;
  const row = 1 + ((width + 7) >> 3);
  const packed = new Uint8Array(row * height);
  for (let y = 0; y < height; y += 256) {
    const rows = Math.min(256, height - y);
    const px = new Uint32Array(ctx.getImageData(0, y, width, rows).data.buffer);
    for (let r = 0, i = 0; r < rows; r++) {
      const start = (y + r) * row + 1;
      for (let x = 0; x < width; x++, i++) {
        if (px[i] === 0xffffffff) packed[start + (x >> 3)] |= 0x80 >> (x & 7);
        else if (px[i] !== 0xff000000) return null;
      }
    }
  }
  const zipped = new Blob([packed]).stream().pipeThrough(new CompressionStream("deflate"));
  const data = new Uint8Array(await new Response(zipped).arrayBuffer());
  const chunk = (type: string, body: Uint8Array): Uint8Array[] => {
    const name = Uint8Array.from(type, (c) => c.charCodeAt(0));
    const word = (n: number) => Uint8Array.of(n >>> 24, n >>> 16, n >>> 8, n);
    return [word(body.length), name, body, word(crc32([name, body]))];
  };
  const head = new Uint8Array(13);
  const view = new DataView(head.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  head[8] = 1; // one bit, greyscale
  const parts = [
    Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10),
    ...chunk("IHDR", head),
    ...chunk("IDAT", data),
    ...chunk("IEND", new Uint8Array(0)),
  ];
  return new Blob(parts as BlobPart[], { type: "image/png" });
}

async function thumbOf(source: CanvasImageSource, w: number, h: number): Promise<Blob> {
  const scale = Math.min(1, THUMB_PX / Math.max(w, h));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(w * scale));
  canvas.height = Math.max(1, Math.round(h * scale));
  const ctx = canvas.getContext("2d")!;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  const blob = await toBlob(canvas, "image/png");
  canvas.width = canvas.height = 0;
  return blob;
}

/** Wrap a stored JPG, or null if the browser can't open it after all. */
async function finishJpeg(image: FoundImage, data: Uint8Array): Promise<ExtractedImage | null> {
  const blob = new Blob([data as Uint8Array<ArrayBuffer>], { type: "image/jpeg" });
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const { naturalWidth: width, naturalHeight: height } = img;
    return {
      pages: image.pages, width, height, type: "jpg", blob, reduced: false,
      thumb: await thumbOf(img, width, height),
    };
  } catch {
    return null;
  } finally {
    URL.revokeObjectURL(url);
  }
}

export interface ExtractOptions {
  format: ImageFormat;
  onProgress?(done: number, total: number): void;
  shouldCancel?(): boolean;
}

export type ExtractResult =
  | { ok: true; images: ExtractedImage[]; failed: number }
  | { ok: false; reason: "cancelled" };

export async function extractImages(found: Found, opts: ExtractOptions): Promise<ExtractResult> {
  const { lib, images } = found;
  const done = new Array<ExtractedImage | null>(images.length).fill(null);
  let finished = 0;
  let paused = 0;
  /** Let the page repaint and take a click on Stop, but not for every speck. */
  const step = async () => {
    if (performance.now() - paused > 40) {
      opts.onProgress?.(finished, images.length);
      await new Promise((r) => setTimeout(r));
      paused = performance.now();
    }
    return opts.shouldCancel?.() ?? false;
  };

  // First the ones that need no drawing.
  const draw: number[] = [];
  for (let i = 0; i < images.length; i++) {
    const jpeg = hasMask(lib, images[i].stream) ? null : storedJpeg(lib, images[i]);
    done[i] = jpeg && (await finishJpeg(images[i], jpeg));
    if (!done[i]) {
      draw.push(i);
      continue;
    }
    finished++;
    if (await step()) return { ok: false, reason: "cancelled" };
  }

  const { openWatchedPdf } = draw.length
    ? await loadPart(() => import("./pdfWatch"))
    : { openWatchedPdf: null };
  while (draw.length) {
    const batch: number[] = [];
    let size = 0;
    while (draw.length && batch.length < BATCH_COUNT && (!batch.length || size < BATCH_BYTES)) {
      const i = draw.shift()!;
      batch.push(i);
      size += images[i].stream.getContents().length;
    }
    const opened = await openWatchedPdf!(await scratchPdf(found, batch.map((i) => images[i])));
    try {
      for (let k = 0; k < batch.length; k++) {
        if (await step()) return { ok: false, reason: "cancelled" };
        const i = batch[k];
        try {
          done[i] = await drawOne(found, images[i], await opened.doc.getPage(k + 1), opts.format);
        } catch (e) {
          console.warn("[extract-images] a picture could not be drawn", e);
        }
        // Without its decoder a picture comes out blank, not as an error.
        opened.assertComplete();
        finished++;
      }
    } finally {
      await opened.close().catch(() => {});
    }
  }
  opts.onProgress?.(finished, images.length);

  // The same picture stored more than once, which merged files are full of.
  const unique = new Map<string, ExtractedImage>();
  for (const image of done) {
    if (!image) continue;
    const hash = await crypto.subtle.digest("SHA-256", await image.blob.arrayBuffer());
    const key = Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("");
    const same = unique.get(key);
    if (same) same.pages = [...new Set([...same.pages, ...image.pages])].sort((a, b) => a - b);
    else unique.set(key, { ...image, pages: [...image.pages] });
  }
  return {
    ok: true,
    images: [...unique.values()],
    failed: done.filter((d) => !d).length,
  };
}

async function drawOne(
  { lib }: Found,
  image: FoundImage,
  page: import("./pdf").PdfPage,
  format: ImageFormat,
): Promise<ExtractedImage> {
  const full = page.getViewport({ scale: 1 });
  const { canvas, ctx, scale } = canvasFor(full.width, full.height);
  try {
    await page.render({
      canvas,
      canvasContext: ctx,
      viewport: page.getViewport({ scale }),
      background: "rgba(0,0,0,0)",
    }).promise;
    const { width, height } = canvas;
    const opaque = isOpaque(ctx);
    // A mask that hides nothing is no reason to give up the original JPG.
    if (opaque && hasMask(lib, image.stream)) {
      const jpeg = storedJpeg(lib, image);
      const kept = jpeg && (await finishJpeg(image, jpeg));
      if (kept) return kept;
    }
    // A stencil has no colours, only where to put ink. It is usually the text
    // layer of a scan, so show it as ink on paper.
    const jpg = format === "jpg";
    if (!opaque && (jpg || isStencil(lib, image.stream))) {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalCompositeOperation = "destination-over";
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, width, height);
    }
    const { dict } = image.stream;
    const oneBit = isStencil(lib, image.stream) || number(lib, dict, "BitsPerComponent") === 1;
    const blob =
      (!jpg && oneBit && (await blackAndWhitePng(ctx))) ||
      (await toBlob(canvas, jpg ? "image/jpeg" : "image/png", JPEG_QUALITY));
    return {
      pages: image.pages,
      width,
      height,
      type: jpg ? "jpg" : "png",
      blob,
      thumb: Math.max(width, height) > THUMB_PX ? await thumbOf(canvas, width, height) : blob,
      reduced: scale < 1,
    };
  } finally {
    page.cleanup();
    canvas.width = canvas.height = 0;
  }
}
