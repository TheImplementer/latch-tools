// -----------------------------------------------------------------------
// Finds the metadata blocks inside a photo file, without interpreting them.
// src/lib/photoMetadata.ts turns the blocks into fields.
//
// The rule here: whatever can't be followed sets `partial`, and whatever is
// present but not understood goes in `notes`. Skipping something quietly is how
// a photo with a location in it ends up described as clean.
// -----------------------------------------------------------------------
import { isMetaSegment } from "./jpegSegments";

export type PhotoKind = "jpeg" | "png" | "webp" | "heic" | "avif" | "tiff";

export interface RawBlocks {
  tiff: Uint8Array[];
  xmp: Uint8Array[];
  iptc: Uint8Array[];
  /** Free text. `time` is a PNG's own timestamp, in EXIF's date format. */
  texts: { from: "jpeg" | "png" | "photoshop"; key: string; value: string }[];
  thumbnail?: Uint8Array;
  /** Present but not decoded, in plain words. */
  notes: Set<string>;
  partial: boolean;
}

export const newRaw = (): RawBlocks => ({
  tiff: [],
  xmp: [],
  iptc: [],
  texts: [],
  notes: new Set(),
  partial: false,
});

const CREDENTIALS = "Content Credentials, a signed record of how the picture was made";
const APP_DATA = "data added by a camera or app";
const VIDEO = "a short video stored with the photo, which can hold a location of its own";
const AFTER = "data stored after the end of the picture";

/** Upper limit on any one block that gets unpacked or reassembled. */
const MAX_BLOCK = 8 * 1024 * 1024;

// ---- Bytes ------------------------------------------------------------------

export const ascii = (b: Uint8Array, at: number, len: number) => {
  let s = "";
  for (let i = at; i < at + len && i < b.length; i++) s += String.fromCharCode(b[i]);
  return s;
};
export const latin1 = (b: Uint8Array) => new TextDecoder("latin1").decode(b);
/** UTF-8 if it's valid, otherwise the Latin-1 that older software wrote. */
export function text(b: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(b);
  } catch {
    return latin1(b);
  }
}
export const view = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);

const isJpeg = (b: Uint8Array, at = 0) => b[at] === 0xff && b[at + 1] === 0xd8 && b[at + 2] === 0xff;
const blank = (b: Uint8Array) => b.every((x) => x === 0);

function concat(parts: Uint8Array[]): Uint8Array {
  if (parts.length === 1) return parts[0];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

// ---- Entry point ------------------------------------------------------------

/** Null when the bytes aren't one of the formats we read. */
export function sniff(b: Uint8Array): PhotoKind | null {
  if (b[0] === 0xff && b[1] === 0xd8) return "jpeg";
  if (ascii(b, 0, 8) === "\x89PNG\r\n\x1a\n") return "png";
  if (ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 4) === "WEBP") return "webp";
  const order = ascii(b, 0, 4);
  if (order === "II*\0" || order === "MM\0*") return "tiff";
  if (ascii(b, 4, 4) === "ftyp") {
    // The major brand can be generic (mif1), so look at the whole list.
    const brands = ascii(b, 8, Math.min(view(b).getUint32(0), 256) - 8);
    if (/avif|avis/.test(brands)) return "avif";
    if (/hei[cxms]|hev[cxms]|mif1|msf1/.test(brands)) return "heic";
  }
  return null;
}

export async function collectBlocks(b: Uint8Array, kind: PhotoKind): Promise<RawBlocks> {
  const raw = newRaw();
  try {
    if (kind === "jpeg") fromJpegFile(b, raw);
    else if (kind === "png") await fromPng(b, raw);
    else if (kind === "webp") fromWebp(b, raw);
    else if (kind === "tiff") raw.tiff.push(b);
    else fromHeif(b, raw);
  } catch {
    raw.partial = true;
  }
  return raw;
}

// ---- JPEG -------------------------------------------------------------------

const XMP_SIG = "http://ns.adobe.com/xap/1.0/\0";
const XMP_MORE = "http://ns.adobe.com/xmp/extension/\0";
const PHOTOSHOP = "Photoshop 3.0\0";

function fromJpegFile(b: Uint8Array, raw: RawBlocks) {
  let at = fromJpeg(b, raw);
  // Phones append previews, depth maps and videos after the picture. Those
  // extra pictures are whole JPEGs, and can carry EXIF of their own.
  for (let n = 0; n < 32 && at < b.length; n++) {
    let next = b.indexOf(0xff, at);
    while (next >= 0 && !isJpeg(b, next)) next = b.indexOf(0xff, next + 1);
    const gap = b.subarray(at, next < 0 ? b.length : next);
    if (!blank(gap)) {
      const head = ascii(gap, 0, 256);
      if (/ftyp|MotionPhoto/.test(head)) {
        raw.notes.add(VIDEO);
        return;
      }
      raw.notes.add(AFTER);
    }
    if (next < 0) return;
    const extra = newRaw();
    const end = fromJpeg(b.subarray(next), extra);
    // Three matching bytes inside other data aren't a picture.
    if (extra.partial && !extra.tiff.length && !extra.xmp.length && !extra.iptc.length) {
      raw.notes.add(AFTER);
      at = next + 3;
      continue;
    }
    raw.tiff.push(...extra.tiff);
    raw.xmp.push(...extra.xmp);
    raw.iptc.push(...extra.iptc);
    raw.texts.push(...extra.texts);
    for (const note of extra.notes) raw.notes.add(note);
    raw.partial ||= extra.partial;
    at = next + end;
  }
}

/** Walk one whole JPEG, picture data included. Returns where it ends. */
function fromJpeg(b: Uint8Array, raw: RawBlocks): number {
  const exif: Uint8Array[] = [];
  const photoshop: Uint8Array[] = [];
  const more = new Map<string, { size: number; parts: Map<number, Uint8Array> }>();
  let scanning = false;
  let ended = false;
  let i = 2;

  while (i + 1 < b.length) {
    if (b[i] !== 0xff) {
      // Inside the picture data this is normal. Between header segments it
      // means something is damaged, though the next marker may still be good.
      if (!scanning) raw.partial = true;
      i = b.indexOf(0xff, i);
      if (i < 0) break;
      continue;
    }
    const m = b[i + 1];
    if (m === 0xff) {
      i++;
      continue;
    }
    if (m === 0xd9) {
      ended = true;
      i += 2;
      break;
    }
    if (m === 0 || m === 1 || (m >= 0xd0 && m <= 0xd7)) {
      i += 2;
      continue;
    }
    const end = i + 2 + ((b[i + 2] << 8) | b[i + 3]);
    if (end < i + 4 || end > b.length) {
      raw.partial = true;
      // Still salvage a cut-off EXIF block: its first fields may be whole.
      const rest = b.subarray(i + 4);
      if (m === 0xe1 && ascii(rest, 0, 5) === "Exif\0") exif.push(rest.subarray(6));
      i = b.length;
      break;
    }
    if (m === 0xda) scanning = true;
    else if (isMetaSegment(b, i, m)) jpegBlock(m, b.subarray(i + 4, end), { exif, photoshop, more }, raw);
    i = end;
  }
  if (!ended) raw.partial = true;

  raw.tiff.push(...exif);
  if (photoshop.length) fromPhotoshop(concat(photoshop), raw);
  for (const { size, parts } of more.values()) {
    const list = [...parts].sort((x, y) => x[0] - y[0]);
    const whole = list.every(([at], n) => at === (n ? list[n - 1][0] + list[n - 1][1].length : 0));
    const data = concat(list.map(([, p]) => p));
    if (whole && data.length === size && size <= MAX_BLOCK) raw.xmp.push(data);
    else raw.notes.add("extra editing or depth data, which can include a location");
  }
  return i < 0 ? b.length : i;
}

function jpegBlock(
  marker: number,
  body: Uint8Array,
  split: {
    exif: Uint8Array[];
    photoshop: Uint8Array[];
    more: Map<string, { size: number; parts: Map<number, Uint8Array> }>;
  },
  raw: RawBlocks,
) {
  const sig = ascii(body, 0, 40);
  if (marker === 0xfe) {
    raw.texts.push({ from: "jpeg", key: "Comment", value: text(body) });
  } else if (marker === 0xe1 && sig.startsWith("Exif\0")) {
    const part = body.subarray(6);
    // A block over 64 KB runs on into the next segment, with no header of its own.
    if (split.exif.length && !/^(II\*\0|MM\0\*)/.test(ascii(part, 0, 4))) {
      split.exif.push(concat([split.exif.pop()!, part]));
    } else split.exif.push(part);
  } else if (marker === 0xe1 && sig.startsWith(XMP_SIG)) {
    raw.xmp.push(body.subarray(XMP_SIG.length));
  } else if (marker === 0xe1 && sig.startsWith(XMP_MORE)) {
    // 32-character ID, total size, offset of this piece, then the piece.
    const at = XMP_MORE.length;
    const id = ascii(body, at, 32);
    const dv = view(body);
    const entry = split.more.get(id) ?? { size: dv.getUint32(at + 32), parts: new Map() };
    entry.parts.set(dv.getUint32(at + 36), body.subarray(at + 40));
    split.more.set(id, entry);
  } else if (marker === 0xed && sig.startsWith(PHOTOSHOP)) {
    split.photoshop.push(body.subarray(PHOTOSHOP.length));
  } else if (marker === 0xeb && ascii(body, 0, 64).includes("jumb")) {
    raw.notes.add(CREDENTIALS);
  } else if (marker === 0xe2 && sig.startsWith("MPF\0")) {
    // An index of the extra pictures. fromJpegFile reads those directly.
  } else {
    raw.notes.add(APP_DATA);
  }
}

/** Photoshop resources that only describe printing, resolution and display. */
const PLAIN_RESOURCES = new Set([
  0x03e9, 0x03ea, 0x03ed, 0x03f3, 0x03f5, 0x03f8, 0x0400, 0x0402, 0x0406, 0x0408, 0x040a, 0x040d, 0x0411, 0x0414,
  0x0419, 0x041a, 0x041e, 0x0421, 0x0425, 0x0426, 0x0428, 0x042d, 0x0430, 0x043a, 0x043b, 0x043c, 0x2710,
]);

export function fromPhotoshop(b: Uint8Array, raw: RawBlocks) {
  const dv = view(b);
  let i = 0;
  while (i + 12 <= b.length && /^[A-Za-z0-9]{4}$/.test(ascii(b, i, 4))) {
    const id = dv.getUint16(i + 4);
    const name = b[i + 6] + 1;
    i += 6 + name + (name % 2);
    if (i + 4 > b.length) break;
    const len = dv.getUint32(i);
    i += 4;
    if (i + len > b.length) break;
    const body = b.subarray(i, i + len);
    if (id === 0x0404) raw.iptc.push(body);
    else if (id === 0x0422) raw.tiff.push(stripExifSig(body));
    else if (id === 0x0424) raw.xmp.push(body);
    else if (id === 0x040b) raw.texts.push({ from: "photoshop", key: "Web address", value: text(body) });
    else if ((id === 0x040c || id === 0x0409) && isJpeg(body, 28)) raw.thumbnail ??= body.subarray(28);
    else if (!PLAIN_RESOURCES.has(id)) raw.notes.add("Photoshop's own notes about the file");
    i += len + (len % 2);
  }
  if (i < b.length && !blank(b.subarray(i))) raw.partial = true;
}

/** Some software keeps JPEG's "Exif\0\0" prefix where it doesn't belong. */
const stripExifSig = (b: Uint8Array) => (ascii(b, 0, 5) === "Exif\0" ? b.subarray(6) : b);

// ---- PNG --------------------------------------------------------------------

const PNG_PICTURE =
  /^(IHDR|PLTE|IDAT|tRNS|gAMA|cHRM|sRGB|iCCP|cICP|mDCV|cLLI|mDCv|cLLi|sBIT|bKGD|hIST|pHYs|sPLT|acTL|fcTL|fdAT|oFFs|sCAL|sTER|iDOT|vpAg)$/;

async function fromPng(b: Uint8Array, raw: RawBlocks) {
  const dv = view(b);
  let i = 8;
  let ended = false;
  while (i + 12 <= b.length) {
    const len = dv.getUint32(i);
    const type = ascii(b, i + 4, 4);
    const end = i + 8 + len;
    if (end + 4 > b.length) break;
    const body = b.subarray(i + 8, end);
    i = end + 4;
    if (type === "IEND") {
      ended = true;
      break;
    }
    if (type === "eXIf") raw.tiff.push(stripExifSig(body));
    else if (type === "caBX") raw.notes.add(CREDENTIALS);
    else if (type === "tIME" && len === 7) {
      const p = (n: number) => String(n).padStart(2, "0");
      const day = `${view(body).getUint16(0)}:${p(body[2])}:${p(body[3])}`;
      raw.texts.push({ from: "png", key: "time", value: `${day} ${p(body[4])}:${p(body[5])}:${p(body[6])}` });
    } else if (type === "tEXt" || type === "zTXt" || type === "iTXt") {
      const t = await pngText(type, body);
      if (!t) raw.partial = true;
      else takePngText(t.key, t.value, raw);
    } else if (!PNG_PICTURE.test(type)) raw.notes.add(APP_DATA);
  }
  if (!ended) raw.partial = true;
  // Cropping tools have been known to leave the rest of the old picture here.
  else if (!blank(b.subarray(i))) raw.notes.add(AFTER);
}

async function pngText(type: string, b: Uint8Array): Promise<{ key: string; value: Uint8Array } | null> {
  const nul = b.indexOf(0);
  if (nul < 1) return null;
  const key = latin1(b.subarray(0, nul));
  if (type === "tEXt") return { key, value: b.subarray(nul + 1) };
  if (type === "zTXt") {
    const value = await inflate(b.subarray(nul + 2));
    return value && { key, value };
  }
  // iTXt: compression flag, method, language\0, translated keyword\0, text
  const packed = b[nul + 1] === 1;
  const lang = b.indexOf(0, nul + 3);
  const at = lang < 0 ? -1 : b.indexOf(0, lang + 1);
  if (at < 0) return null;
  const rest = b.subarray(at + 1);
  const value = packed ? await inflate(rest) : rest;
  return value && { key, value };
}

/** Unpack, up to a limit: a tiny chunk can be made to expand without end. */
async function inflate(b: Uint8Array): Promise<Uint8Array | null> {
  try {
    const stream = new Blob([b as BlobPart]).stream().pipeThrough(new DecompressionStream("deflate"));
    const reader = stream.getReader();
    const parts: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      size += value.length;
      if (size > MAX_BLOCK) {
        await reader.cancel();
        return null;
      }
    }
    return concat(parts);
  } catch {
    return null;
  }
}

function takePngText(key: string, value: Uint8Array, raw: RawBlocks) {
  if (key === "XML:com.adobe.xmp") {
    raw.xmp.push(value);
    return;
  }
  // ImageMagick stores whole EXIF, XMP and IPTC blocks as hex: a name, a
  // length, then the digits.
  if (/^Raw profile type /i.test(key)) {
    const name = key.slice(17).toLowerCase();
    if (name === "icc" || name === "icm") return;
    const hex = latin1(value).trim().split(/\s+/).slice(2).join("");
    const bytes = new Uint8Array(hex.length >> 1);
    for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    if (ascii(bytes, 0, 5) === "Exif\0") raw.tiff.push(bytes.subarray(6));
    else if (ascii(bytes, 0, XMP_SIG.length) === XMP_SIG) raw.xmp.push(bytes.subarray(XMP_SIG.length));
    else if (name === "xmp") raw.xmp.push(bytes);
    else if (ascii(bytes, 0, PHOTOSHOP.length) === PHOTOSHOP) fromPhotoshop(bytes.subarray(PHOTOSHOP.length), raw);
    else if (ascii(bytes, 0, 4) === "8BIM") fromPhotoshop(bytes, raw);
    else if (bytes[0] === 0x1c) raw.iptc.push(bytes);
    else raw.notes.add(APP_DATA);
    return;
  }
  raw.texts.push({ from: "png", key, value: text(value) });
}

// ---- WebP -------------------------------------------------------------------

function fromWebp(b: Uint8Array, raw: RawBlocks) {
  const dv = view(b);
  // The header says how long the file should be.
  const stop = dv.getUint32(4, true) + 8;
  if (stop > b.length + 1) raw.partial = true;
  let i = 12;
  while (i + 8 <= Math.min(stop, b.length)) {
    const type = ascii(b, i, 4);
    const len = dv.getUint32(i + 4, true);
    const end = i + 8 + len;
    if (end > b.length) {
      raw.partial = true;
      return;
    }
    const body = b.subarray(i + 8, end);
    if (type === "EXIF") raw.tiff.push(stripExifSig(body));
    else if (type === "XMP ") raw.xmp.push(body);
    else if (type === "C2PA") raw.notes.add(CREDENTIALS);
    else if (!/^(VP8 |VP8L|VP8X|ALPH|ANIM|ANMF|ICCP)$/.test(type)) raw.notes.add(APP_DATA);
    i = end + (len % 2);
  }
  if (stop < b.length && !blank(b.subarray(stop))) raw.notes.add(AFTER);
}

// ---- HEIC and AVIF ----------------------------------------------------------
// Both are ISO media files. A "meta" box lists the items in the file (iinf) and
// where each one's bytes are (iloc). EXIF and XMP are items like any other.

interface Box {
  type: string;
  start: number;
  end: number;
}

function boxes(b: Uint8Array, from: number, to: number): { list: Box[]; whole: boolean } {
  const dv = view(b);
  const list: Box[] = [];
  let i = from;
  while (i + 8 <= to) {
    let size = dv.getUint32(i);
    let head = 8;
    if (size === 1) {
      if (i + 16 > to) return { list, whole: false };
      size = Number(dv.getBigUint64(i + 8));
      head = 16;
    } else if (size === 0) size = to - i;
    if (size < head || i + size > to) return { list, whole: false };
    list.push({ type: ascii(b, i + 4, 4), start: i + head, end: i + size });
    i += size;
  }
  return { list, whole: i === to };
}

function fromHeif(b: Uint8Array, raw: RawBlocks) {
  const top = boxes(b, 0, b.length);
  if (!top.whole) raw.partial = true;
  for (const x of top.list) {
    if (x.type === "uuid" && ascii(b, x.start, 64).includes("c2pa")) raw.notes.add(CREDENTIALS);
    else if (x.type === "mpvd") raw.notes.add(VIDEO);
    else if (!/^(ftyp|meta|mdat|moov|free|skip|wide|pdin)$/.test(x.type)) raw.notes.add(APP_DATA);
  }
  const meta = top.list.find((x) => x.type === "meta");
  if (!meta) {
    raw.partial = true;
    return;
  }
  const inner = boxes(b, meta.start + 4, meta.end);
  const iinf = inner.list.find((x) => x.type === "iinf");
  const iloc = inner.list.find((x) => x.type === "iloc");
  if (!inner.whole || !iinf || !iloc) raw.partial = true;
  if (!iinf || !iloc) return;
  const dv = view(b);

  const wanted = new Map<number, "exif" | "xmp">();
  const wide = b[iinf.start] !== 0;
  const promised = wide ? dv.getUint32(iinf.start + 4) : dv.getUint16(iinf.start + 4);
  const entries = boxes(b, iinf.start + (wide ? 8 : 6), iinf.end).list.filter((x) => x.type === "infe");
  if (entries.length !== promised) raw.partial = true;
  for (const infe of entries) {
    const version = b[infe.start];
    const id = version === 3 ? dv.getUint32(infe.start + 4) : dv.getUint16(infe.start + 4);
    const rest = ascii(b, infe.start + (version === 3 ? 10 : 8), infe.end - infe.start);
    if (version >= 2 && rest.startsWith("Exif")) wanted.set(id, "exif");
    else if (rest.includes("application/rdf+xml")) wanted.set(id, "xmp");
  }
  if (!wanted.size) return;

  const items = itemBytes(b, iloc, inner.list.find((x) => x.type === "idat"), wanted);
  for (const [id, what] of wanted) {
    const data = items.get(id);
    if (!data || data.length < 5) raw.partial = true;
    else if (what === "xmp") raw.xmp.push(data);
    // An Exif item opens with the offset of the TIFF header after these 4 bytes.
    else raw.tiff.push(data.subarray(4 + view(data).getUint32(0)));
  }
}

function itemBytes(
  b: Uint8Array,
  iloc: Box,
  idat: Box | undefined,
  wanted: Map<number, unknown>,
): Map<number, Uint8Array> {
  const dv = view(b);
  const version = b[iloc.start];
  let i = iloc.start + 4;
  const num = (size: number) => {
    const v = size === 8 ? Number(dv.getBigUint64(i)) : size === 4 ? dv.getUint32(i) : size === 2 ? dv.getUint16(i) : 0;
    i += size;
    return v;
  };
  const sizes = num(2);
  const offsetSize = sizes >> 12;
  const lengthSize = (sizes >> 8) & 15;
  const baseSize = (sizes >> 4) & 15;
  const indexSize = version ? sizes & 15 : 0;
  const count = num(version === 2 ? 4 : 2);

  const out = new Map<number, Uint8Array>();
  for (let n = 0; n < count && i < iloc.end && out.size < wanted.size; n++) {
    const id = num(version === 2 ? 4 : 2);
    const method = version ? num(2) & 15 : 0;
    i += 2; // data reference index
    const base = num(baseSize);
    const extents = num(2);
    const each = indexSize + offsetSize + lengthSize;
    if (!wanted.has(id)) {
      i += extents * each;
      continue;
    }
    const parts: Uint8Array[] = [];
    let size = 0;
    // Pieces that take no space in the table could be claimed without limit.
    let whole = method < 2 && each > 0 && (method === 0 || !!idat);
    for (let e = 0; e < extents && whole; e++) {
      i += indexSize;
      const from = base + num(offsetSize) + (method === 1 ? idat!.start : 0);
      const to = from + num(lengthSize);
      size += to - from;
      if (to > b.length || size > MAX_BLOCK) whole = false;
      else parts.push(b.subarray(from, to));
    }
    if (!whole) break;
    out.set(id, concat(parts));
  }
  return out;
}
