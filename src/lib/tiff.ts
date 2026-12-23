// -----------------------------------------------------------------------
// TIFF reader for /tiff-to-jpg/ and /tiff-to-png/. Runs inside tiff.worker.ts.
//
// TIFF is a container for dozens of ways to store a picture, and the usual
// JavaScript decoder (utif2) draws something for nearly all of them: missing
// strips come out black, unknown layouts come out scrambled, and nothing says
// so. For a converter that is the worst outcome, because the visitor deletes
// the original. So the file structure and the pixel layout are read here, where
// anything not understood can be refused with a reason, and utif2 supplies the
// parts that are pure decoding: its JPEG decoder and its fax code tables.
// It is imported only for files that need them.
//
// The layout rules follow libtiff, which tests/tiff-converters.spec.ts compares
// against (through sharp).
// -----------------------------------------------------------------------

import { loadPart } from "./loadPart";

export type TiffErrorCode =
  | "NOT_TIFF"
  | "BIGTIFF"
  | "CAMERA_RAW"
  | "TRUNCATED"
  | "DAMAGED"
  | "UNSUPPORTED_COMPRESSION"
  | "UNSUPPORTED_DEPTH"
  | "UNSUPPORTED_COLOUR"
  | "UNSUPPORTED_LAYOUT"
  | "TOO_MANY_PIXELS"
  | "TOO_MANY_PAGES"
  | "NO_PAGES";

/** `message` is plain language and safe to show as it is. */
export class TiffError extends Error {
  code: TiffErrorCode;
  /** For NOT_TIFF: what the file really is, when that can be told. */
  kind?: OtherFormat;
  constructor(code: TiffErrorCode, message: string, kind?: OtherFormat) {
    super(message);
    this.name = "TiffError";
    this.code = code;
    this.kind = kind;
  }
}

export type OtherFormat =
  | "jpeg"
  | "png"
  | "gif"
  | "webp"
  | "bmp"
  | "pdf"
  | "heic"
  | "avif"
  | "jxl"
  | "psd"
  | "zip"
  | "html";

/** RGBA is 4 bytes a pixel, so this is 400 MB before anything is encoded. */
export const MAX_PIXELS = 100_000_000;
export const MAX_PAGES = 500;

// ---- Structure -----------------------------------------------------------

interface Entry {
  type: number;
  count: number;
  /** Where the values start, whether inline or elsewhere in the file. */
  at: number;
}

type Ifd = Map<number, Entry>;

export interface TiffFile {
  bytes: Uint8Array;
  view: DataView;
  little: boolean;
  /** Full-size pictures, in file order. */
  pages: Ifd[];
  /** Reduced-size copies and masks that were left out. */
  skipped: number;
  /** The list of pages ends in a pointer to nowhere, so some may be lost. */
  cutShort: boolean;
}

const T = {
  NewSubfileType: 254,
  SubfileType: 255,
  Width: 256,
  Height: 257,
  Bits: 258,
  Compression: 259,
  Photometric: 262,
  FillOrder: 266,
  StripOffsets: 273,
  Orientation: 274,
  Samples: 277,
  RowsPerStrip: 278,
  StripCounts: 279,
  XRes: 282,
  YRes: 283,
  Planar: 284,
  T4Options: 292,
  ResUnit: 296,
  Predictor: 317,
  ColorMap: 320,
  TileWidth: 322,
  TileHeight: 323,
  TileOffsets: 324,
  TileCounts: 325,
  SubIfds: 330,
  InkSet: 332,
  ExtraSamples: 338,
  SampleFormat: 339,
  JpegTables: 347,
  Icc: 34675,
  DngVersion: 50706,
} as const;

/** Bytes per value, by TIFF field type. */
const TYPE_SIZE = [0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8, 4];

const damaged = (what: string) =>
  new TiffError("DAMAGED", `The file is damaged: ${what}.`);
const truncated = () =>
  new TiffError(
    "TRUNCATED",
    "Part of the file is missing. It may be an unfinished download or copy, so try getting it again.",
  );

const ascii = (b: Uint8Array, at: number, n: number) =>
  String.fromCharCode(...b.subarray(at, at + n));

/** Name the real format of a file that isn't a TIFF, from its first bytes. */
export function sniffOther(b: Uint8Array): OtherFormat | undefined {
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpeg";
  if (ascii(b, 0, 4) === "\x89PNG") return "png";
  if (ascii(b, 0, 4) === "GIF8") return "gif";
  if (ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 4) === "WEBP") return "webp";
  if (ascii(b, 0, 4) === "8BPS") return "psd";
  if (ascii(b, 0, 4) === "PK\x03\x04") return "zip";
  if (ascii(b, 0, 1024).includes("%PDF-")) return "pdf";
  if ((b[0] === 0xff && b[1] === 0x0a) || ascii(b, 4, 4) === "JXL ")
    return "jxl";
  if (ascii(b, 4, 4) === "ftyp") {
    const brand = ascii(b, 8, 4);
    if (brand === "avif" || brand === "avis") return "avif";
    if (/^(hei|hev|mif1|msf1)/.test(brand)) return "heic";
  }
  // Two letters is a thin signature, so check BMP's reserved zeroes as well.
  if (ascii(b, 0, 2) === "BM" && !(b[6] | b[7] | b[8] | b[9])) return "bmp";
  if (/^\s*<(!doctype html|html)/i.test(ascii(b, 0, 64))) return "html";
  return undefined;
}

const OTHER_NAME: Record<OtherFormat, string> = {
  jpeg: "a JPG (JPEG)",
  png: "a PNG",
  gif: "a GIF",
  webp: "a WebP",
  bmp: "a BMP",
  pdf: "a PDF",
  heic: "a HEIC",
  avif: "an AVIF",
  jxl: "a JPEG XL",
  psd: "a Photoshop document",
  zip: "a ZIP archive",
  html: "a saved web page",
};

/** Read the list of pages. Pixel data isn't touched, so this is quick. */
export function openTiff(bytes: Uint8Array): TiffFile {
  const order = ascii(bytes, 0, 2);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const little = order === "II";
  const magic = bytes.length >= 8 ? view.getUint16(2, little) : 0;

  if ((order !== "II" && order !== "MM") || (magic !== 42 && magic !== 43)) {
    if (bytes.length === 0)
      throw new TiffError("NOT_TIFF", "The file is empty.");
    const kind = sniffOther(bytes);
    throw new TiffError(
      "NOT_TIFF",
      kind
        ? `The name says TIFF, but the file is really ${OTHER_NAME[kind]}.`
        : "The name says TIFF, but the contents don't match. The file may be damaged, or it may be another kind of file.",
      kind,
    );
  }
  if (magic === 43) {
    throw new TiffError(
      "BIGTIFF",
      "This is a BigTIFF, a variant for very large files that this tool can't read. Saving it again as a standard TIFF will fix that.",
    );
  }

  const file: TiffFile = {
    bytes,
    view,
    little,
    pages: [],
    skipped: 0,
    cutShort: false,
  };

  const all: Ifd[] = [];
  const seen = new Set<number>();
  let at = view.getUint32(4, little);
  while (at !== 0 && !seen.has(at)) {
    seen.add(at);
    try {
      const { ifd, next } = readIfd(file, at);
      all.push(ifd);
      if (next === undefined) {
        file.cutShort = true;
        break;
      }
      at = next;
    } catch (err) {
      if (all.length === 0) throw err;
      file.cutShort = true;
      break;
    }
    if (all.length > MAX_PAGES) {
      throw new TiffError(
        "TOO_MANY_PAGES",
        `This file has more than ${MAX_PAGES} pages. Split it into smaller files first.`,
      );
    }
  }

  const images = all.filter((i) => i.has(T.Width) && i.has(T.Height));
  if (images.some((i) => isRaw(file, i))) {
    throw new TiffError(
      "CAMERA_RAW",
      "This is a camera raw file built on TIFF. It needs developing in a raw editor such as Lightroom or darktable before it can be converted.",
    );
  }

  let pages = choosePages(file, images);
  if (pages.every((p) => isReduced(file, p))) {
    // Some files keep only a preview in the main list and hang the real picture
    // off it. Prefer that one, but never end up with nothing.
    const nested = images.flatMap((i) => subImages(file, i));
    if (nested.some((i) => isRaw(file, i))) {
      throw new TiffError(
        "CAMERA_RAW",
        "This is a camera raw file built on TIFF. It needs developing in a raw editor such as Lightroom or darktable before it can be converted.",
      );
    }
    const full = nested.filter((i) => !isReduced(file, i) && !isMask(file, i));
    if (full.length) pages = full;
  }
  if (pages.length === 0) {
    throw new TiffError("NO_PAGES", "There is no picture in this file.");
  }
  file.pages = pages;
  file.skipped = images.filter((i) => !pages.includes(i)).length;
  return file;
}

function readIfd(file: TiffFile, at: number): { ifd: Ifd; next?: number } {
  const { view, little, bytes } = file;
  if (at < 8 || at + 2 > bytes.length) throw truncated();
  const n = view.getUint16(at, little);
  const end = at + 2 + n * 12;
  if (n === 0) throw damaged("a page has no description");
  if (end > bytes.length) throw truncated();
  const ifd: Ifd = new Map();
  for (let i = 0; i < n; i++) {
    const e = at + 2 + i * 12;
    const type = view.getUint16(e + 2, little);
    const count = view.getUint32(e + 4, little);
    const size = (TYPE_SIZE[type] ?? 0) * count;
    if (!size) continue; // Unknown types are to be skipped, says the spec.
    ifd.set(view.getUint16(e, little), {
      type,
      count,
      at: size <= 4 ? e + 8 : view.getUint32(e + 8, little),
    });
  }
  // A file cut right after its last entry has this page, but no way of telling
  // whether another one followed.
  const next =
    end + 4 <= bytes.length ? view.getUint32(end, little) : undefined;
  return { ifd, next };
}

/** Every value of a numeric tag, or undefined if the page doesn't have it. */
function numbers(file: TiffFile, ifd: Ifd, tag: number): number[] | undefined {
  const e = ifd.get(tag);
  if (!e) return undefined;
  const { view, little, bytes } = file;
  const size = TYPE_SIZE[e.type];
  if (e.at + size * e.count > bytes.length) throw truncated();
  const out = new Array<number>(e.count);
  for (let i = 0; i < e.count; i++) {
    const p = e.at + i * size;
    switch (e.type) {
      case 3:
        out[i] = view.getUint16(p, little);
        break;
      case 4:
      case 13:
        out[i] = view.getUint32(p, little);
        break;
      case 5:
        out[i] =
          view.getUint32(p, little) / (view.getUint32(p + 4, little) || NaN);
        break;
      case 1:
      case 7:
        out[i] = bytes[p];
        break;
      default:
        throw damaged(`one of its settings (${tag}) has the wrong type`);
    }
  }
  return out;
}

const first = (file: TiffFile, ifd: Ifd, tag: number, fallback: number) =>
  numbers(file, ifd, tag)?.[0] ?? fallback;

function isRaw(file: TiffFile, ifd: Ifd): boolean {
  const photometric = first(file, ifd, T.Photometric, -1);
  return (
    ifd.has(T.DngVersion) || photometric === 32803 || photometric === 34892
  );
}

const isMask = (file: TiffFile, ifd: Ifd) =>
  (first(file, ifd, T.NewSubfileType, 0) & 4) !== 0 ||
  first(file, ifd, T.Photometric, -1) === 4;

/** Marked by its writer as a smaller copy of another picture in the file. */
function isReduced(file: TiffFile, ifd: Ifd): boolean {
  if (ifd.has(T.NewSubfileType))
    return (first(file, ifd, T.NewSubfileType, 0) & 1) !== 0;
  return first(file, ifd, T.SubfileType, 0) === 2;
}

/**
 * Leave out thumbnails and masks. The flag alone isn't enough to drop a
 * picture: some writers set it on real pages, and losing a page is worse than
 * saving a thumbnail. So a "reduced" picture goes only when the file also holds
 * an unflagged one that is at least as big both ways.
 */
function choosePages(file: TiffFile, images: Ifd[]): Ifd[] {
  const size = (i: Ifd) => [
    first(file, i, T.Width, 0),
    first(file, i, T.Height, 0),
  ];
  const full = images.filter((i) => !isReduced(file, i) && !isMask(file, i));
  const pages = images.filter((i) => {
    if (isMask(file, i)) return false;
    if (!isReduced(file, i)) return true;
    const [w, h] = size(i);
    return !full.some((f) => size(f)[0] >= w && size(f)[1] >= h);
  });
  return pages.length ? pages : images;
}

function subImages(file: TiffFile, ifd: Ifd): Ifd[] {
  const out: Ifd[] = [];
  try {
    for (const at of numbers(file, ifd, T.SubIfds) ?? []) {
      const sub = readIfd(file, at).ifd;
      if (sub.has(T.Width) && sub.has(T.Height)) out.push(sub);
    }
  } catch {
    // Nested pictures are a bonus. The main list is still good.
  }
  return out;
}

// ---- One page's pixels ---------------------------------------------------

export interface PageNotes {
  /** CMYK turned into RGB by arithmetic, without its colour profile. */
  cmyk?: boolean;
  /** 16 bits per channel cut down to 8. */
  sixteenBit?: boolean;
  /** Rows or columns repeated because the pixels weren't square. */
  stretched?: boolean;
  /** Extra channels that weren't transparency and were left out. */
  extraChannel?: boolean;
  /** Transparency taken from a channel the file doesn't label. */
  unlabelledAlpha?: boolean;
  /** Stored as pure black and white, one bit a pixel. */
  blackAndWhite?: boolean;
  /** Fax rows that couldn't be read and were filled in. */
  damagedRows?: number;
}

export interface TiffPage {
  width: number;
  height: number;
  /** Straight (not premultiplied) RGBA. */
  rgba: Uint8ClampedArray<ArrayBuffer>;
  hasAlpha: boolean;
  /** Pixels per inch across and down, when the file gives them. */
  dpi?: [number, number];
  /** The colour profile the RGB or grey values are written in. */
  icc?: { space: "RGB" | "GRAY"; bytes: Uint8Array<ArrayBuffer> };
  notes: PageNotes;
}

const COMPRESSION_NAME: Record<number, string> = {
  6: "an old form of JPEG compression that was dropped from the TIFF standard",
  9: "JBIG compression",
  10: "JBIG compression",
  32766: "NeXT compression",
  32809: "ThunderScan compression",
  34661: "JBIG compression",
  34676: "LogLuv compression",
  34677: "LogLuv compression",
  34712: "JPEG 2000 compression",
  33003: "JPEG 2000 compression",
  33005: "JPEG 2000 compression",
  34925: "LZMA compression",
  50000: "Zstandard compression",
  50001: "WebP compression",
  50002: "JPEG XL compression",
};

const COLOUR_NAME: Record<number, string> = {
  4: "a transparency mask",
  6: "uncompressed YCbCr colour",
  8: "Lab colour",
  9: "Lab colour",
  10: "Lab colour",
  32844: "LogLuv colour",
  32845: "LogLuv colour",
};

const SUPPORTED_COMPRESSION = new Set([1, 2, 3, 4, 5, 7, 8, 32946, 32773]);

interface Layout {
  width: number;
  height: number;
  bits: number;
  samples: number;
  compression: number;
  photometric: number;
  /** Colour channels: 1, 3 or 4. */
  colours: number;
  /** Which sample is opacity, or -1. */
  alphaAt: number;
  premultiplied: boolean;
  /** The opacity channel is a guess. */
  unlabelled: boolean;
  planar: boolean;
  fillReversed: boolean;
  predictor: boolean;
  notes: PageNotes;
}

function readLayout(file: TiffFile, ifd: Ifd): Layout {
  const get = (tag: number, fallback: number) =>
    first(file, ifd, tag, fallback);
  const width = get(T.Width, 0);
  const height = get(T.Height, 0);
  if (!width || !height) throw damaged("the picture has no size");

  const samples = get(T.Samples, 1);
  const depths = numbers(file, ifd, T.Bits) ?? [1];
  const bits = depths[0];
  const compression = get(T.Compression, 1);
  const formats = numbers(file, ifd, T.SampleFormat) ?? [1];
  const notes: PageNotes = {};

  if (!SUPPORTED_COMPRESSION.has(compression)) {
    throw new TiffError(
      "UNSUPPORTED_COMPRESSION",
      `This TIFF uses ${COMPRESSION_NAME[compression] ?? `a rare type of compression (number ${compression})`}, which this tool can't read. Saving it again with LZW or ZIP compression will fix that.`,
    );
  }

  const fax = compression >= 2 && compression <= 4;
  // libtiff guesses the same way when a writer leaves the colour type out.
  const photometric = get(T.Photometric, fax ? 0 : samples >= 3 ? 2 : 1);

  if (formats.some((f) => f === 3 || f === 6)) {
    throw new TiffError(
      "UNSUPPORTED_DEPTH",
      `This TIFF stores ${bits}-bit floating point values, as used for HDR and scientific images. How bright they should look isn't recorded in the file, so export it as 8-bit or 16-bit from the program that made it.`,
    );
  }
  if (formats.some((f) => f === 2 || f === 5)) {
    throw new TiffError(
      "UNSUPPORTED_DEPTH",
      "This TIFF stores signed numbers, as used for measurements and maps. Export it as an ordinary 8-bit or 16-bit image first.",
    );
  }
  if (depths.some((d) => d !== bits)) {
    throw new TiffError(
      "UNSUPPORTED_DEPTH",
      `This TIFF uses a different number of bits for each channel (${depths.join(", ")}), which this tool can't read.`,
    );
  }

  const colours = { 0: 1, 1: 1, 2: 3, 3: 1, 5: 4, 6: 3 }[photometric];
  if (!colours || (photometric === 6 && compression !== 7)) {
    throw new TiffError(
      "UNSUPPORTED_COLOUR",
      `This TIFF uses ${COLOUR_NAME[photometric] ?? `a rare type of colour (number ${photometric})`}, which this tool can't read. Converting it to RGB in the program that made it will fix that.`,
    );
  }
  if (samples < colours || samples > 32)
    throw damaged("the number of colour channels doesn't add up");
  if (photometric === 5 && get(T.InkSet, 1) !== 1) {
    throw new TiffError(
      "UNSUPPORTED_COLOUR",
      "This TIFF is separated into special printing inks, not the usual CMYK, so its colours can't be worked out here.",
    );
  }

  const depthOk =
    bits === 8 ||
    (bits === 16 && photometric !== 3 && compression !== 7) ||
    ([1, 2, 4].includes(bits) && compression !== 7);
  if (!depthOk || (fax && (bits !== 1 || samples !== 1))) {
    throw new TiffError(
      "UNSUPPORTED_DEPTH",
      `This TIFF uses ${bits} bits per channel${fax ? " with fax compression" : ""}, which this tool can't read. Export it as 8-bit or 16-bit first.`,
    );
  }

  const predictor = get(T.Predictor, 1);
  const predicts =
    compression === 5 || compression === 8 || compression === 32946;
  if (predicts && (predictor > 2 || (predictor === 2 && bits < 8))) {
    throw new TiffError(
      "UNSUPPORTED_COMPRESSION",
      "This TIFF was compressed in a rare way that this tool can't read. Saving it again with plain LZW or ZIP compression will fix that.",
    );
  }

  const planar = get(T.Planar, 1) === 2 && samples > 1;
  if (planar && photometric === 6) {
    throw new TiffError(
      "UNSUPPORTED_LAYOUT",
      "This TIFF keeps its brightness and colour in separate JPEGs, which this tool can't read.",
    );
  }

  // 1 = premultiplied opacity, 2 = straight opacity. Anything else is a channel
  // the file doesn't explain. With one of those beside grey or RGB it is nearly
  // always opacity: true of all 27 such pages in a sweep of 14,500 TIFFs that
  // ship with macOS and its apps, and how libvips and macOS both read them.
  // Several of them, or one beside CMYK (a spot ink), are left out.
  const extras = numbers(file, ifd, T.ExtraSamples) ?? [];
  const labelled = extras.findIndex((x) => x === 1 || x === 2);
  let alphaAt = -1;
  let unlabelled = false;
  if (labelled >= 0 && colours + labelled < samples) {
    alphaAt = colours + labelled;
  } else if (samples === colours + 1 && colours < 4) {
    alphaAt = colours;
    unlabelled = true;
  }
  if (samples > colours && alphaAt < 0) notes.extraChannel = true;
  if (bits === 16) notes.sixteenBit = true;
  if (bits === 1 && samples === 1) notes.blackAndWhite = true;
  if (photometric === 5) notes.cmyk = true;

  return {
    width,
    height,
    bits,
    samples,
    compression,
    photometric,
    colours,
    alphaAt,
    premultiplied: alphaAt >= 0 && !unlabelled && extras[labelled] === 1,
    unlabelled,
    planar,
    fillReversed: get(T.FillOrder, 1) === 2,
    predictor: predicts && predictor === 2,
    notes,
  };
}

/** Where each strip or tile sits in the file and in the picture. */
interface Segment {
  at: number;
  length: number;
  x: number;
  y: number;
  /** Size as stored. A tile at the edge hangs over; a strip never does. */
  width: number;
  rows: number;
  plane: number;
}

function readSegments(file: TiffFile, ifd: Ifd, l: Layout): Segment[] {
  const tiled = ifd.has(T.TileOffsets);
  const offsets = numbers(file, ifd, tiled ? T.TileOffsets : T.StripOffsets);
  if (!offsets) throw damaged("it doesn't say where the picture data is");
  const counts = numbers(file, ifd, tiled ? T.TileCounts : T.StripCounts);

  const w = tiled ? first(file, ifd, T.TileWidth, 0) : l.width;
  const h = tiled
    ? first(file, ifd, T.TileHeight, 0)
    : Math.min(
        first(file, ifd, T.RowsPerStrip, l.height) || l.height,
        l.height,
      );
  if (!w || !h || w * h > MAX_PIXELS * 2)
    throw damaged("the size of its tiles makes no sense");

  const across = Math.ceil(l.width / w);
  const down = Math.ceil(l.height / h);
  const planes = l.planar ? l.samples : 1;
  if (offsets.length < across * down * planes)
    throw damaged("some of the picture data isn't listed");

  const perRow = Math.ceil((w * l.bits * (l.planar ? 1 : l.samples)) / 8);
  const out: Segment[] = [];
  for (let i = 0; i < across * down * planes; i++) {
    const inPlane = i % (across * down);
    const y = Math.floor(inPlane / across) * h;
    const rows = tiled ? h : Math.min(h, l.height - y);
    const at = offsets[i];
    let length = counts?.[i] ?? 0;
    if (l.compression === 1) {
      // Some writers get the length wrong or leave it out. For plain data the
      // size of the picture already says how much there is.
      length = perRow * rows;
    } else if (!length) {
      if (offsets.length > 1)
        throw damaged("some of the picture data is empty");
      length = file.bytes.length - at;
    }
    if (at < 8 || at + length > file.bytes.length) throw truncated();
    out.push({
      at,
      length,
      x: (inPlane % across) * w,
      y,
      width: w,
      rows,
      plane: Math.floor(i / (across * down)),
    });
  }
  return out;
}

/**
 * Decode one page to RGBA. `onProgress` gets 0 to 1 as strips are read.
 *
 * Samples are first dropped into the RGBA buffer as they are, channel by
 * channel, which makes strips, tiles and separate colour planes the same job.
 * A second pass over the buffer turns them into colour.
 */
export async function decodePage(
  file: TiffFile,
  index: number,
  onProgress?: (done: number) => void,
): Promise<TiffPage> {
  const ifd = file.pages[index];
  const l = readLayout(file, ifd);
  const shape = readShape(file, ifd, l);
  if (shape.width * shape.height > MAX_PIXELS) {
    const mp = Math.round((shape.width * shape.height) / 1e6);
    throw new TiffError(
      "TOO_MANY_PIXELS",
      `This picture is ${l.width} × ${l.height} pixels, about ${mp} megapixels at full size. The most this tool can take is ${MAX_PIXELS / 1e6} megapixels.`,
    );
  }

  const palette =
    l.photometric === 3 ? readPalette(file, ifd, l.bits) : undefined;
  const segments = readSegments(file, ifd, l);
  const rgba = new Uint8ClampedArray(l.width * l.height * 4);
  // CMYK fills all four slots, so its opacity needs somewhere else to go.
  const alpha =
    l.alphaAt >= 0 && l.colours === 4
      ? new Uint8Array(l.width * l.height)
      : undefined;
  let badRows = 0;

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const raw = file.bytes.subarray(seg.at, seg.at + seg.length);
    if (l.compression === 7) {
      const tables = ifd.has(T.JpegTables)
        ? Uint8Array.from(numbers(file, ifd, T.JpegTables)!)
        : undefined;
      const jpeg = await decodeJpeg(raw, tables, l, seg);
      place(l, seg, jpeg.data, jpeg.width, 8, false, rgba, alpha);
    } else {
      const { data, bad } = await unpack(file, ifd, l, seg, raw);
      badRows += bad;
      place(l, seg, data, seg.width, l.bits, file.little, rgba, alpha);
    }
    onProgress?.((i + 1) / segments.length);
  }

  if (badRows) {
    // A few bad rows are normal for a fax that came down a phone line. More
    // than that and the page can't be trusted.
    if (badRows > Math.max(1, l.height * 0.05))
      throw damaged(`${badRows} of its ${l.height} rows can't be read`);
    l.notes.damagedRows = badRows;
  }

  const hasAlpha = colourise(l, rgba, alpha, palette);
  return reshape(file, ifd, l, shape, rgba, hasAlpha);
}

function readPalette(file: TiffFile, ifd: Ifd, bits: number): Uint8Array {
  const map = numbers(file, ifd, T.ColorMap);
  const n = 1 << bits;
  if (!map || map.length < n * 3) throw damaged("its colour table is missing");
  // Values run to 65535, but some old writers stopped at 255.
  const shift = map.some((v) => v > 255) ? 8 : 0;
  const out = new Uint8Array(n * 3);
  for (let i = 0; i < n; i++) {
    out[i * 3] = map[i] >> shift;
    out[i * 3 + 1] = map[n + i] >> shift;
    out[i * 3 + 2] = map[2 * n + i] >> shift;
  }
  return out;
}

/** Copy a decoded strip or tile into the picture, one channel per slot. */
function place(
  l: Layout,
  seg: Segment,
  data: Uint8Array | Uint8ClampedArray,
  dataWidth: number,
  bits: number,
  little: boolean,
  rgba: Uint8ClampedArray,
  alpha: Uint8Array | undefined,
): void {
  const perPixel = l.planar ? 1 : l.samples;
  const rowBytes = Math.ceil((dataWidth * bits * perPixel) / 8);
  const cols = Math.min(seg.width, l.width - seg.x);
  const rows = Math.min(seg.rows, l.height - seg.y);

  for (let s = 0; s < perPixel; s++) {
    const sample = l.planar ? seg.plane : s;
    const isAlpha = sample === l.alphaAt;
    if (sample >= l.colours && !isAlpha) continue;
    const target = isAlpha && alpha ? alpha : rgba;
    const step = target === alpha ? 1 : 4;
    const slot = isAlpha ? (alpha ? 0 : 3) : sample;
    for (let y = 0; y < rows; y++) {
      let to = ((seg.y + y) * l.width + seg.x) * step + slot;
      const from = y * rowBytes;
      if (bits >= 8) {
        // For 16-bit samples only the high byte is kept, as libvips does.
        const size = bits / 8;
        const stride = perPixel * size;
        let p = from + s * size + (size === 2 && little ? 1 : 0);
        for (let x = 0; x < cols; x++, p += stride, to += step)
          target[to] = data[p];
      } else {
        const mask = (1 << bits) - 1;
        const scale = l.photometric === 3 ? 1 : 255 / mask;
        let bit = s * bits;
        for (let x = 0; x < cols; x++, bit += perPixel * bits, to += step) {
          const v = (data[from + (bit >> 3)] >> (8 - bits - (bit & 7))) & mask;
          target[to] = v * scale;
        }
      }
    }
  }
}

/** Turn raw samples into RGBA in place. Returns whether anything is see-through. */
function colourise(
  l: Layout,
  px: Uint8ClampedArray,
  alpha: Uint8Array | undefined,
  palette: Uint8Array | undefined,
): boolean {
  let seeThrough = false;
  if (l.unlabelled) {
    // If the guess would make the whole picture vanish, it was a bad guess.
    let any = false;
    for (let i = 3; i < px.length && !any; i += 4) any = px[i] !== 0;
    if (!any) {
      l.alphaAt = -1;
      l.notes.extraChannel = true;
    }
  }
  const invert = l.photometric === 0 ? 255 : 0;
  for (let i = 0, n = 0; i < px.length; i += 4, n++) {
    let a = l.alphaAt < 0 ? 255 : alpha ? alpha[n] : px[i + 3];
    if (palette) {
      const c = px[i] * 3;
      px[i] = palette[c];
      px[i + 1] = palette[c + 1];
      px[i + 2] = palette[c + 2];
    } else if (l.colours === 1) {
      px[i] = px[i + 1] = px[i + 2] = px[i] ^ invert;
    } else if (l.colours === 4) {
      const light = (255 - px[i + 3]) / 255;
      px[i] = (255 - px[i]) * light;
      px[i + 1] = (255 - px[i + 1]) * light;
      px[i + 2] = (255 - px[i + 2]) * light;
    }
    if (l.premultiplied && a > 0 && a < 255) {
      const k = 255 / a;
      px[i] *= k;
      px[i + 1] *= k;
      px[i + 2] *= k;
    }
    px[i + 3] = a;
    if (a < 255) seeThrough = true;
  }
  if (seeThrough && l.unlabelled) l.notes.unlabelledAlpha = true;
  return seeThrough;
}

// ---- Shape: pixel proportions, orientation, resolution -------------------

interface Shape {
  width: number;
  height: number;
  orientation: number;
  dpi?: [number, number];
}

/**
 * Work out the size to export. Faxes sent in standard mode have about 204 dots
 * per inch across but 98 down, so shown pixel for pixel they look squashed to
 * half height. The coarser direction is stretched to match, by repeating whole
 * rows so black and white stays black and white. Differences under 10% (a fine
 * fax is 204 × 196) are left alone: the eye doesn't notice, and it keeps every
 * pixel as it was.
 */
function readShape(file: TiffFile, ifd: Ifd, l: Layout): Shape {
  const orientation = first(file, ifd, T.Orientation, 1);
  const x = first(file, ifd, T.XRes, 0);
  const y = first(file, ifd, T.YRes, 0);
  const shape: Shape = {
    width: l.width,
    height: l.height,
    orientation: orientation >= 1 && orientation <= 8 ? orientation : 1,
  };
  if (!(x > 0 && y > 0 && isFinite(x) && isFinite(y))) return shape;

  const ratio = x / y;
  let dpi: [number, number] = [x, y];
  // Beyond 4.5 to 1 the numbers are more likely wrong than meant.
  if (ratio > 1.1 && ratio < 4.5) {
    shape.height = Math.round(l.height * ratio);
    dpi = [x, x];
  } else if (ratio < 1 / 1.1 && ratio > 1 / 4.5) {
    shape.width = Math.round(l.width / ratio);
    dpi = [y, y];
  }
  const unit = first(file, ifd, T.ResUnit, 2);
  const perInch = unit === 2 ? 1 : unit === 3 ? 2.54 : 0;
  dpi = [dpi[0] * perInch, dpi[1] * perInch];
  if (dpi.every((d) => d >= 10 && d <= 20000)) shape.dpi = dpi;
  return shape;
}

function reshape(
  file: TiffFile,
  ifd: Ifd,
  l: Layout,
  shape: Shape,
  rgba: Uint8ClampedArray<ArrayBuffer>,
  hasAlpha: boolean,
): TiffPage {
  const { orientation: o, width: w, height: h } = shape;
  const sideways = o >= 5;
  const outW = sideways ? h : w;
  const outH = sideways ? w : h;
  const stretched = w !== l.width || h !== l.height;
  let out = rgba;

  if (o !== 1 || stretched) {
    out = new Uint8ClampedArray(outW * outH * 4);
    const src = new Uint32Array(rgba.buffer);
    const dst = new Uint32Array(out.buffer);
    // Which way the stored rows and columns run, for the eight orientations.
    const flipX = o === 2 || o === 3 || o === 7 || o === 8;
    const flipY = o === 3 || o === 4 || o === 6 || o === 7;
    const mapX = Uint32Array.from({ length: w }, (_, x) =>
      Math.floor(((x + 0.5) * l.width) / w),
    );
    let to = 0;
    for (let y = 0; y < outH; y++) {
      for (let x = 0; x < outW; x++) {
        let sx = sideways ? y : x;
        let sy = sideways ? x : y;
        if (flipX) sx = w - 1 - sx;
        if (flipY) sy = h - 1 - sy;
        if (stretched) {
          sx = mapX[sx];
          sy = Math.floor(((sy + 0.5) * l.height) / h);
        }
        dst[to++] = src[sy * l.width + sx];
      }
    }
  }

  const notes = { ...l.notes };
  if (stretched) notes.stretched = true;
  const dpi = shape.dpi;
  return {
    width: outW,
    height: outH,
    rgba: out,
    hasAlpha,
    dpi: dpi && sideways ? [dpi[1], dpi[0]] : dpi,
    icc: readProfile(file, ifd, l),
    notes,
  };
}

/**
 * The colour profile, if it still describes the values we output. Without it an
 * Adobe RGB photo comes out dull. A CMYK profile describes the ink values that
 * have just been converted away, so it is dropped.
 */
function readProfile(file: TiffFile, ifd: Ifd, l: Layout): TiffPage["icc"] {
  const e = ifd.get(T.Icc);
  if (!e || e.count < 132 || e.at + e.count > file.bytes.length)
    return undefined;
  const bytes = file.bytes.slice(e.at, e.at + e.count);
  if (ascii(bytes, 36, 4) !== "acsp") return undefined;
  const space = ascii(bytes, 16, 4).trim();
  if (space === "RGB" && [2, 3, 6].includes(l.photometric))
    return { space, bytes };
  if (space === "GRAY" && l.photometric <= 1) return { space, bytes };
  return undefined;
}

// ---- Decompression -------------------------------------------------------

async function unpack(
  file: TiffFile,
  ifd: Ifd,
  l: Layout,
  seg: Segment,
  raw: Uint8Array,
): Promise<{ data: Uint8Array; bad: number }> {
  const perPixel = l.planar ? 1 : l.samples;
  const rowBytes = Math.ceil((seg.width * l.bits * perPixel) / 8);
  const size = rowBytes * seg.rows;

  let src = raw;
  if (l.fillReversed) {
    src = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) src[i] = reverseBits(raw[i]);
  }

  let data: Uint8Array;
  switch (l.compression) {
    case 1:
      return { data: src, bad: 0 };
    case 2:
    case 3:
    case 4: {
      const options = first(file, ifd, T.T4Options, 0);
      const mode =
        l.compression === 2
          ? "mh"
          : l.compression === 4
            ? "t6"
            : options & 1
              ? "t4-2d"
              : "t4-1d";
      return decodeFax(src, seg.width, seg.rows, mode);
    }
    case 5:
      data = decodeLzw(src, size);
      break;
    case 32773:
      data = decodePackBits(src, size);
      break;
    default:
      data = await inflate(src, size);
  }
  if (l.predictor) {
    // Each value was stored as the difference from the pixel to its left.
    for (let y = 0; y < seg.rows; y++) {
      const row = y * rowBytes;
      if (l.bits === 8) {
        for (let i = row + perPixel; i < row + rowBytes; i++)
          data[i] += data[i - perPixel];
      } else {
        const hi = file.little ? 1 : 0;
        const lo = 1 - hi;
        const back = perPixel * 2;
        for (let i = row + back; i < row + rowBytes; i += 2) {
          const sum =
            ((data[i + hi] + data[i + hi - back]) << 8) +
            data[i + lo] +
            data[i + lo - back];
          data[i + hi] = sum >> 8;
          data[i + lo] = sum;
        }
      }
    }
  }
  return { data, bad: 0 };
}

function reverseBits(b: number): number {
  b = ((b & 0xf0) >> 4) | ((b & 0x0f) << 4);
  b = ((b & 0xcc) >> 2) | ((b & 0x33) << 2);
  return ((b & 0xaa) >> 1) | ((b & 0x55) << 1);
}

const shortData = () => damaged("the picture data stops too early");

function decodePackBits(src: Uint8Array, size: number): Uint8Array {
  const out = new Uint8Array(size);
  let o = 0;
  let i = 0;
  while (o < size) {
    if (i >= src.length) throw shortData();
    const n = src[i++];
    if (n < 128) {
      if (i + n >= src.length) throw shortData();
      out.set(src.subarray(i, i + Math.min(n + 1, size - o)), o);
      i += n + 1;
      o += n + 1;
    } else if (n > 128) {
      if (i >= src.length) throw shortData();
      out.fill(src[i++], o, Math.min(o + 257 - n, size));
      o += 257 - n;
    }
  }
  return out;
}

function decodeLzw(src: Uint8Array, size: number): Uint8Array {
  // Before TIFF 6 a few programs packed the codes the other way round.
  if (src[0] === 0 && src[1] & 1) {
    throw new TiffError(
      "UNSUPPORTED_COMPRESSION",
      "This TIFF uses an early form of LZW compression from before the format settled, which this tool can't read. Saving it again in a current program will fix that.",
    );
  }
  const out = new Uint8Array(size);
  // Every code stands for a run already written, so remembering where that run
  // is saves keeping a table of strings.
  const start = new Uint32Array(4097);
  const length = new Uint32Array(4097);
  let next = 258;
  let width = 9;
  let prev = -1;
  let o = 0;
  let acc = 0;
  let have = 0;
  let i = 0;
  while (o < size) {
    while (have < width) {
      if (i >= src.length) throw shortData();
      acc = ((acc << 8) | src[i++]) & 0xffffff;
      have += 8;
    }
    have -= width;
    const code = (acc >> have) & ((1 << width) - 1);
    if (code === 257) throw shortData();
    if (code === 256) {
      next = 258;
      width = 9;
      prev = -1;
      continue;
    }
    const at = o;
    if (code < 256) {
      out[o++] = code;
    } else {
      if (code > next || prev < 0 || next > 4096)
        throw damaged("the compressed data makes no sense");
      // A code may refer to the entry being made right now: the previous run
      // plus its own first byte. Copying byte by byte gets that right.
      const from = code === next ? start[4096] : start[code];
      const n = code === next ? length[4096] + 1 : length[code];
      const end = Math.min(o + n, size);
      for (let p = from; o < end; ) out[o++] = out[p++];
    }
    if (prev >= 0 && next < 4096) {
      start[next] = start[4096];
      length[next] = length[4096] + 1;
      next++;
    }
    // Slot 4096 holds the run just written.
    start[4096] = at;
    length[4096] = o - at;
    prev = code;
    // TIFF widens one code earlier than GIF does.
    if (next >= (1 << width) - 1 && width < 12) width++;
  }
  return out;
}

async function inflate(src: Uint8Array, size: number): Promise<Uint8Array> {
  const out = new Uint8Array(size);
  let o = 0;
  const stream = new Blob([src as Uint8Array<ArrayBuffer>])
    .stream()
    .pipeThrough(new DecompressionStream("deflate"));
  const reader = stream.getReader();
  try {
    // Stop as soon as the strip is full. Some writers leave padding after the
    // compressed data, and reading on to the end would trip over it.
    while (o < size) {
      const { done, value } = await reader.read();
      if (done) break;
      out.set(value.subarray(0, size - o), o);
      o += value.length;
    }
  } catch {
    throw damaged("the compressed data makes no sense");
  } finally {
    reader.cancel().catch(() => {});
  }
  if (o < size) throw shortData();
  return out;
}

// ---- JPEG inside TIFF ----------------------------------------------------

interface JpegDecoder {
  width: number;
  height: number;
  parse(data: Uint8Array): void;
  getData(opts: {
    width: number;
    height: number;
    forceRGB: boolean;
    isSourcePDF: boolean;
  }): Uint8ClampedArray;
}

interface Utif {
  JpegDecoder: new () => JpegDecoder;
  /** [white, black]: run length by code, written as a string of 0s and 1s. */
  decode: { _lens: [Record<string, number>, Record<string, number>] };
}

let utif: Promise<Utif> | undefined;
const loadUtif = () =>
  (utif ??= loadPart(() => import("utif2")).then(
    (m) => ((m as { default?: unknown }).default ?? m) as Utif,
  ));

async function decodeJpeg(
  raw: Uint8Array,
  tables: Uint8Array | undefined,
  l: Layout,
  seg: Segment,
): Promise<{ data: Uint8ClampedArray; width: number }> {
  const { JpegDecoder } = await loadUtif();
  const channels = l.planar ? 1 : l.samples;
  const jpeg = prepareJpeg(raw, tables, l.photometric === 6, channels);
  const decoder = new JpegDecoder();
  let data: Uint8ClampedArray;
  try {
    decoder.parse(jpeg);
    data = decoder.getData({
      width: decoder.width,
      height: decoder.height,
      forceRGB: false,
      // The decoder's name for "leave CMYK as stored, don't invert it".
      isSourcePDF: true,
    });
  } catch {
    throw damaged("the JPEG data inside it makes no sense");
  }
  const rows = Math.min(seg.rows, l.height - seg.y);
  const cols = Math.min(seg.width, l.width - seg.x);
  if (decoder.width < cols || decoder.height < rows)
    throw damaged("the JPEG data inside it is the wrong size");
  return { data, width: decoder.width };
}

/**
 * Join a strip's JPEG data to the tables the TIFF keeps separately, and settle
 * what its channels mean. A TIFF says whether the values are RGB or YCbCr in
 * its own tags, while JPEG decoders guess from markers that a TIFF often leaves
 * out. Swapping in an Adobe marker that states it takes the guess away.
 */
function prepareJpeg(
  raw: Uint8Array,
  tables: Uint8Array | undefined,
  ycc: boolean,
  channels: number,
): Uint8Array {
  const bad = damaged("the JPEG data inside it makes no sense");
  const tail = raw.subarray(Math.max(0, raw.length - 64));
  let ended = false;
  for (let i = 0; i + 1 < tail.length; i++)
    if (tail[i] === 0xff && tail[i + 1] === 0xd9) ended = true;
  if (!ended) throw shortData();

  const parts: Uint8Array[] = [
    Uint8Array.of(
      ...[0xff, 0xd8, 0xff, 0xee, 0, 14, 0x41, 0x64, 0x6f, 0x62, 0x65],
      ...[0, 100, 0, 0, 0, 0, ycc ? 1 : 0],
    ),
  ];
  let frame = false;
  for (const src of tables ? [tables, raw] : [raw]) {
    if (src[0] !== 0xff || src[1] !== 0xd8) throw bad;
    let i = 2;
    while (i + 3 < src.length) {
      if (src[i] !== 0xff) throw bad;
      const marker = src[i + 1];
      if (marker === 0xff) {
        i++;
        continue;
      }
      if (marker === 0xd9) break;
      const end = i + 2 + ((src[i + 2] << 8) | src[i + 3]);
      if (end > src.length) throw bad;
      if (
        marker >= 0xc0 &&
        marker <= 0xcf &&
        ![0xc4, 0xc8, 0xcc].includes(marker)
      ) {
        frame = true;
        if (marker > 0xc2 || src[i + 4] !== 8) {
          throw new TiffError(
            "UNSUPPORTED_COMPRESSION",
            "This TIFF holds a rare kind of JPEG data (lossless, or more than 8 bits) that this tool can't read. Saving it again with LZW or ZIP compression will fix that.",
          );
        }
        if (src[i + 9] !== channels) throw bad;
      }
      if (marker === 0xda) {
        parts.push(src.subarray(i));
        break;
      }
      const isApp = marker >= 0xe0 && marker <= 0xef;
      if (!isApp && marker !== 0xfe) parts.push(src.subarray(i, end));
      i = end;
    }
  }
  if (!frame) throw bad;
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

// ---- Fax (CCITT) compression ---------------------------------------------

type FaxMode = "mh" | "t4-1d" | "t4-2d" | "t6";

/** Longest run-length code. */
const RUN_BITS = 13;
let runTables: Promise<[Uint16Array, Uint16Array]> | undefined;

/** T.6 vertical codes: length, code, distance from the change above. */
const VERTICAL = [
  [1, 1, 0],
  [3, 3, 1],
  [3, 2, -1],
  [6, 3, 2],
  [6, 2, -2],
  [7, 3, 3],
  [7, 2, -3],
];

/** For every 13-bit lookahead: run length << 4 | code length, or 0. */
const loadRunTables = () =>
  (runTables ??= loadUtif().then(
    ({ decode }) =>
      decode._lens.map((codes) => {
        const table = new Uint16Array(1 << RUN_BITS);
        for (const [code, run] of Object.entries(codes)) {
          const spare = RUN_BITS - code.length;
          const from = parseInt(code, 2) << spare;
          table.fill((run << 4) | code.length, from, from + (1 << spare));
        }
        return table;
      }) as [Uint16Array, Uint16Array],
  ));

/**
 * Fax rows to packed bits, 1 for black. Four flavours share this: Modified
 * Huffman (rows on their own, byte aligned), T.4 one- and two-dimensional
 * (rows separated by an end-of-line code) and T.6, where every row is described
 * by how it differs from the one above.
 *
 * `bad` counts rows that couldn't be read. In T.4 the next end-of-line code
 * gets things back on track, so a bad row repeats the one above, as fax
 * machines do. T.6 has nothing to catch hold of again: it throws.
 */
async function decodeFax(
  src: Uint8Array,
  width: number,
  rows: number,
  mode: FaxMode,
): Promise<{ data: Uint8Array; bad: number }> {
  const tables = await loadRunTables();
  const rowBytes = Math.ceil(width / 8);
  const data = new Uint8Array(rowBytes * rows);
  const totalBits = src.length * 8;
  let pos = 0;

  /** The next n bits (n ≤ 16) without moving on. Zeroes past the end. */
  const peek = (n: number) => {
    const i = pos >> 3;
    const three =
      ((src[i] ?? 0) << 16) | ((src[i + 1] ?? 0) << 8) | (src[i + 2] ?? 0);
    return (three >> (24 - (pos & 7) - n)) & ((1 << n) - 1);
  };

  /** A whole run, extension codes included, or -1. */
  const run = (colour: number) => {
    let total = 0;
    for (;;) {
      const hit = tables[colour][peek(RUN_BITS)];
      if (!hit) return -1;
      pos += hit & 15;
      total += hit >> 4;
      if (hit >> 4 < 64) return pos > totalBits ? -1 : total;
    }
  };

  // A row is kept as the positions where the colour changes: even entries turn
  // black, odd ones turn white again. The end is padded with `width`.
  let above: number[] = [width, width, width];
  let row: number[] = [];
  const change = (at: number) => {
    // A zero-length run is two changes in one place, which is no change.
    if (row.length && row[row.length - 1] === at) row.pop();
    else row.push(at);
  };

  const readRow1d = () => {
    row = [];
    let at = 0;
    for (let colour = 0; at < width; colour ^= 1) {
      const n = run(colour);
      if (n < 0 || at + n > width) return false;
      at += n;
      change(at);
    }
    return true;
  };

  const readRow2d = () => {
    row = [];
    let a0 = -1;
    let colour = 0;
    let i = 0;
    while (a0 < width) {
      // b1: the next change above, to the right, away from our colour.
      i = Math.max(0, i - 2);
      if ((i & 1) !== colour) i++;
      while (above[i] <= a0 && above[i] < width) i += 2;
      const b1 = above[i] ?? width;
      const b2 = above[i + 1] ?? width;
      const bits = peek(7);
      if (bits >> 4 === 1) {
        // Horizontal: two ordinary runs, one of each colour.
        pos += 3;
        const one = run(colour);
        const two = one < 0 ? -1 : run(colour ^ 1);
        if (two < 0) return false;
        const from = Math.max(a0, 0);
        a0 = from + one + two;
        if (a0 > width) return false;
        change(from + one);
        change(a0);
        continue;
      }
      if (bits >> 3 === 1) {
        // Pass: the run above ends before ours does.
        pos += 4;
        a0 = b2;
        continue;
      }
      // Vertical: our change is within three pixels of the one above.
      const v = VERTICAL.find(([n, code]) => bits >> (7 - n) === code);
      if (!v) return false;
      pos += v[0];
      const shift = v[2];
      const a1 = b1 + shift;
      if (a1 > width || a1 < Math.max(a0, 0) || pos > totalBits) return false;
      change(a1);
      a0 = a1;
      colour ^= 1;
    }
    return true;
  };

  const paint = (y: number) => {
    const base = y * rowBytes;
    for (let i = 0; i < row.length; i += 2) {
      const to = Math.min(row[i + 1] ?? width, width);
      for (let x = row[i]; x < to; ) {
        if ((x & 7) === 0 && to - x >= 8) {
          data[base + (x >> 3)] = 255;
          x += 8;
        } else {
          data[base + (x >> 3)] |= 128 >> (x & 7);
          x++;
        }
      }
    }
  };

  const isT4 = mode === "t4-1d" || mode === "t4-2d";
  /** Skip padding zeroes and an end-of-line code. False if there isn't one. */
  const endOfLine = () => {
    if (peek(11) !== 0) return false;
    let p = pos + 11;
    while (p < totalBits && !((src[p >> 3] >> (7 - (p & 7))) & 1)) p++;
    // Nothing but zeroes left is padding: go to the end, and the page is over.
    pos = Math.min(p + 1, totalBits);
    return p < totalBits;
  };

  let bad = 0;
  let y = 0;
  let flat = mode !== "t6"; // Is the next row coded on its own?
  let lost = false; // Waiting for a row that doesn't lean on a bad one.
  for (; y < rows; y++) {
    if (isT4) {
      let marks = 0;
      while (endOfLine()) {
        marks++;
        if (mode === "t4-2d") {
          flat = peek(1) === 1;
          pos++;
        }
      }
      // Several in a row mean the end of the page. The first row may follow a
      // pair, because some machines open with one.
      if (marks > 2 || (marks === 2 && y > 0)) break;
    } else if (mode === "t6" && peek(12) === 1) {
      break;
    } else if (mode === "mh") {
      pos = (pos + 7) & ~7;
    }
    if (pos >= totalBits) break;

    let ok = false;
    if (!(lost && !flat)) ok = flat ? readRow1d() : readRow2d();
    if (ok) {
      lost = false;
      above = row;
      above.push(width, width, width);
      paint(y);
      continue;
    }
    if (!isT4)
      throw damaged(`the fax data can't be read past row ${y + 1} of ${rows}`);
    bad++;
    lost = true;
    if (y > 0) data.copyWithin(y * rowBytes, (y - 1) * rowBytes, y * rowBytes);
    while (pos < totalBits && peek(12) !== 1) pos++;
  }
  // Rows that never came stay white, and count against the page.
  return { data, bad: bad + (rows - y) };
}
