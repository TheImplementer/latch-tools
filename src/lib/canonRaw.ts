// Gets the JPG out of a Canon CR2 or CR3. The camera stores one, finished and
// usually full size, next to the sensor data. The picture is copied as it is,
// so nothing is decoded or compressed again; only its header is written here,
// because the stored one says nothing about rotation, colour space or date.
//
// Only slices of the file are read, never the whole thing.

export type RawReason = "EMPTY" | "NOT_CANON" | "IS_JPEG" | "OLD_CRW" | "CUT_OFF" | "NO_JPG";

export class RawError extends Error {
  constructor(readonly reason: RawReason) {
    super(reason);
  }
}

export interface RawPhoto {
  /** The JPG as it will be seen, after turning. */
  width: number;
  height: number;
  /** Size of the full photo, if the JPG inside is much smaller. */
  fullSize?: { width: number; height: number };
  adobeRgb: boolean;
  /** More than one shot in the file: a raw burst. Only the first is read. */
  burst: boolean;
  /** When it was taken, as a ZIP stores it. 0 if unknown. */
  dosTime: number;
  /** A small copy for the list, if the file has one. */
  thumb?: Blob;
  /** Read the picture and put the finished file together. */
  save(): Promise<Blob>;
}

/** An Exif entry with its value as raw bytes, so it can be copied unread. */
interface Field {
  type: number;
  count: number;
  data: Uint8Array<ArrayBuffer>;
}
interface Tiff {
  little: boolean;
  /** The main directories in order, then the Exif one. */
  ifds: Map<number, Field>[];
  exif: Map<number, Field>;
}
interface Range {
  at: number;
  size: number;
}

const HEAD = 256 * 1024;
const MAX_MOOV = 16 * 1024 * 1024;
const TYPE_SIZE = [0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8];

const T = {
  Make: 0x010f,
  Model: 0x0110,
  StripOffsets: 0x0111,
  Orientation: 0x0112,
  StripByteCounts: 0x0117,
  DateTime: 0x0132,
  ThumbOffset: 0x0201,
  ThumbSize: 0x0202,
  ExifIfd: 0x8769,
  ExifVersion: 0x9000,
  DateTimeOriginal: 0x9003,
  ColorSpace: 0xa001,
  PixelX: 0xa002,
  PixelY: 0xa003,
} as const;

/**
 * What the JPG keeps: when, with which camera and lens, and at what settings.
 * It is a list of what to copy, not of what to drop, so the location, serial
 * numbers, owner's name and Canon's private data stay behind without having to
 * be recognised.
 */
const KEEP_MAIN = [T.Make, T.Model, T.DateTime];
const KEEP_EXIF = [
  0x829a, 0x829d, // exposure time, f-number
  0x8822, 0x8827, 0x8830, 0x8831, 0x8832, // program, ISO in its several forms
  T.ExifVersion, T.DateTimeOriginal, 0x9004, 0x9010, 0x9011, 0x9012, // dates, time zones
  0x9201, 0x9202, 0x9204, 0x9205, 0x9207, 0x9209, 0x920a, // shutter to focal length
  0x9290, 0x9291, 0x9292, // fractions of a second
  0xa402, 0xa403, 0xa406, // exposure mode, white balance, scene
  0xa432, 0xa433, 0xa434, // lens
];

// ---- Bytes ------------------------------------------------------------------

const read = async (file: Blob, at: number, size: number) =>
  new Uint8Array(await file.slice(at, at + size).arrayBuffer());
const view = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);
const ascii = (b: Uint8Array, at: number, size: number) =>
  String.fromCharCode(...b.subarray(at, at + size));
const isJpeg = (b: Uint8Array, at = 0) => b[at] === 0xff && b[at + 1] === 0xd8 && b[at + 2] === 0xff;

// ---- TIFF, which CR2 is and CR3 has pieces of ---------------------------------

function readTiff(b: Uint8Array<ArrayBuffer>): Tiff | undefined {
  if (b.length < 8) return;
  const v = view(b);
  const little = v.getUint16(0) === 0x4949;
  if (!little && v.getUint16(0) !== 0x4d4d) return;

  const directory = (at: number) => {
    const fields = new Map<number, Field>();
    if (at < 8 || at + 2 > b.length) return { fields, next: 0 };
    const n = v.getUint16(at, little);
    const end = at + 2 + n * 12;
    for (let e = at + 2; e < end && e + 12 <= b.length; e += 12) {
      const type = v.getUint16(e + 2, little);
      const count = v.getUint32(e + 4, little);
      const size = (TYPE_SIZE[type] ?? 0) * count;
      const from = size > 4 ? v.getUint32(e + 8, little) : e + 8;
      if (size && from + size <= b.length)
        fields.set(v.getUint16(e, little), { type, count, data: b.slice(from, from + size) });
    }
    return { fields, next: end + 4 <= b.length ? v.getUint32(end, little) : 0 };
  };

  const ifds: Map<number, Field>[] = [];
  for (let at = v.getUint32(4, little); at && ifds.length < 8; ) {
    const { fields, next } = directory(at);
    ifds.push(fields);
    at = next;
  }
  const tiff = { little, ifds, exif: new Map<number, Field>() };
  const at = number(tiff, ifds[0], T.ExifIfd);
  if (at) tiff.exif = directory(at).fields;
  return tiff;
}

function number(t: Tiff, fields: Map<number, Field> | undefined, tag: number): number | undefined {
  const f = fields?.get(tag);
  if (!f) return;
  return f.type === 3
    ? view(f.data).getUint16(0, t.little)
    : f.type === 4
      ? view(f.data).getUint32(0, t.little)
      : undefined;
}

function range(t: Tiff, fields: Map<number, Field> | undefined, at: number, size: number) {
  const r = { at: number(t, fields, at) ?? 0, size: number(t, fields, size) ?? 0 };
  return r.at && r.size ? r : undefined;
}

// ---- Finding the pieces -----------------------------------------------------

interface Found {
  /** Best first. */
  pictures: Range[];
  thumb?: Range;
  /** Holds make, model, rotation and date. */
  main?: Tiff;
  /** Holds the settings. In a CR2 it's the same block. */
  settings?: Tiff;
  burst: boolean;
}

function openCr2(head: Uint8Array<ArrayBuffer>): Found {
  const main = readTiff(head);
  if (!main) throw new RawError("NOT_CANON");
  const picture = range(main, main.ifds[0], T.StripOffsets, T.StripByteCounts);
  return {
    pictures: picture ? [picture] : [],
    thumb: range(main, main.ifds[1], T.ThumbOffset, T.ThumbSize),
    main,
    settings: main,
    burst: false,
  };
}

interface Box extends Range {
  type: string;
}

/** The boxes directly inside b[from..to]. `base` is where b starts in the file. */
function boxes(b: Uint8Array, from = 0, to = b.length): Box[] {
  const v = view(b);
  const out: Box[] = [];
  for (let at = from; at + 8 <= to; ) {
    let size = v.getUint32(at);
    let head = 8;
    if (size === 1 && at + 16 <= to) {
      size = v.getUint32(at + 8) * 2 ** 32 + v.getUint32(at + 12);
      head = 16;
    }
    if (size === 0) size = to - at;
    if (size < head || at + size > to) break;
    out.push({ type: ascii(b, at + 4, 4), at: at + head, size: size - head });
    at += size;
  }
  return out;
}

const PREVIEW_UUID = "eaf42b5e1c984b88b9fbb7dc406e4d16";
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

async function openCr3(file: Blob): Promise<Found> {
  const found: Found = { pictures: [], burst: false };
  let preview: Range | undefined;

  for (let at = 0; at + 8 <= file.size; ) {
    const h = await read(file, at, 64);
    const v = view(h);
    let size = v.getUint32(0);
    let head = 8;
    if (size === 1 && h.length >= 16) {
      size = v.getUint32(8) * 2 ** 32 + v.getUint32(12);
      head = 16;
    }
    if (size === 0) size = file.size - at;
    if (size < head) break;
    const type = ascii(h, 4, 4);
    if (type === "moov") {
      if (size > MAX_MOOV) break;
      const moov = await read(file, at + head, size - head);
      if (moov.length < size - head) throw new RawError("CUT_OFF");
      readMoov(moov, at + head, found);
    } else if (type === "uuid" && hex(h.subarray(head, head + 16)) === PREVIEW_UUID) {
      preview = await jpegIn(file, { at: at + head + 16, size: size - head - 16 });
    }
    at += size;
  }
  if (!found.main) throw new RawError(file.size < 1024 * 1024 ? "CUT_OFF" : "NOT_CANON");
  if (preview) found.pictures.push(preview);
  return found;
}

function readMoov(b: Uint8Array<ArrayBuffer>, base: number, found: Found) {
  const top = boxes(b);
  const inside = (parent: Box | undefined, type: string) =>
    parent && boxes(b, parent.at, parent.at + parent.size).find((x) => x.type === type);

  const canon = top.find((x) => x.type === "uuid");
  if (canon) {
    for (const x of boxes(b, canon.at + 16, canon.at + canon.size)) {
      const body = () => b.slice(x.at, x.at + x.size);
      if (x.type === "CMT1") found.main = readTiff(body());
      if (x.type === "CMT2") found.settings = readTiff(body());
      if (x.type === "THMB") {
        const start = findJpeg(b.subarray(x.at, x.at + Math.min(x.size, 64)));
        if (start >= 0) found.thumb = { at: base + x.at + start, size: x.size - start };
      }
    }
  }

  // The first track is the JPG, stored as if it were a one-frame film.
  const media = inside(top.find((x) => x.type === "trak"), "mdia");
  const table = inside(inside(media, "minf"), "stbl");
  const sizes = inside(table, "stsz");
  const long = inside(table, "co64");
  const offsets = long ?? inside(table, "stco");
  if (!sizes || !offsets || sizes.size < 12 || offsets.size < (long ? 16 : 12)) return;
  const v = view(b);
  const count = v.getUint32(sizes.at + 8);
  const same = v.getUint32(sizes.at + 4);
  const size = same || (sizes.size >= 16 ? v.getUint32(sizes.at + 12) : 0);
  const at = long
    ? v.getUint32(offsets.at + 8) * 2 ** 32 + v.getUint32(offsets.at + 12)
    : v.getUint32(offsets.at + 8);
  if (at && size) found.pictures.push({ at, size });
  found.burst = count > 1;
}

const findJpeg = (b: Uint8Array) => {
  for (let i = 0; i + 2 < b.length; i++) if (isJpeg(b, i)) return i;
  return -1;
};

/** A JPG that starts a few bytes into a box, behind a small header. */
async function jpegIn(file: Blob, box: Range): Promise<Range | undefined> {
  const start = findJpeg(await read(file, box.at, Math.min(box.size, 128)));
  return start < 0 ? undefined : { at: box.at + start, size: box.size - start };
}

// ---- The JPG itself ---------------------------------------------------------

interface Header {
  width: number;
  height: number;
  /** Where the segments worth keeping are, from the start of the JPG. */
  keep: Range[];
  /** Where the header ends and the compressed picture starts. */
  end: number;
}

/** Undefined unless it is a kind of JPG that every program can open. */
function readHeader(b: Uint8Array): Header | undefined {
  if (!isJpeg(b)) return;
  const v = view(b);
  const h: Header = { width: 0, height: 0, keep: [], end: 0 };
  for (let at = 2; at + 4 <= b.length; ) {
    if (b[at] !== 0xff) return;
    const marker = b[at + 1];
    if (marker === 0xff) {
      at++;
      continue;
    }
    if (marker === 0xda) {
      h.end = at;
      return h.width && h.height ? h : undefined;
    }
    const size = 2 + v.getUint16(at + 2);
    if (at + size > b.length) return;
    // SOF3 is the lossless kind that holds sensor data, not a picture.
    if (marker >= 0xc0 && marker <= 0xc2 && size >= 10) {
      if (b[at + 4] !== 8) return;
      h.height = v.getUint16(at + 5);
      h.width = v.getUint16(at + 7);
    } else if (marker === 0xc3) return;
    // Exif and a colour profile are written fresh, so drop any that are there.
    if (marker !== 0xe1 && marker !== 0xe2) h.keep.push({ at, size });
    at += size;
  }
}

function segment(marker: number, signature: string, body: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(4 + signature.length + body.length);
  view(out).setUint16(0, 0xff00 | marker);
  view(out).setUint16(2, out.length - 2);
  for (let i = 0; i < signature.length; i++) out[4 + i] = signature.charCodeAt(i);
  out.set(body, 4 + signature.length);
  return out;
}

/** Lay out one directory with its long values behind it. */
function directory(fields: [number, Field][], at: number, little: boolean): Uint8Array {
  fields.sort((a, b) => a[0] - b[0]);
  let long = 2 + fields.length * 12 + 4;
  const even = (n: number) => n + (n & 1);
  const out = new Uint8Array(fields.reduce((n, [, f]) => n + (f.data.length > 4 ? even(f.data.length) : 0), long));
  const v = view(out);
  v.setUint16(0, fields.length, little);
  fields.forEach(([tag, f], i) => {
    const e = 2 + i * 12;
    v.setUint16(e, tag, little);
    v.setUint16(e + 2, f.type, little);
    v.setUint32(e + 4, f.count, little);
    if (f.data.length <= 4) out.set(f.data, e + 8);
    else {
      v.setUint32(e + 8, at + long, little);
      out.set(f.data, long);
      long += even(f.data.length);
    }
  });
  return out;
}

function exifSegment(
  orientation: number,
  from?: { main?: Tiff; settings?: Tiff; width: number; height: number; adobeRgb: boolean },
): Uint8Array<ArrayBuffer> {
  const little = from?.main?.little ?? from?.settings?.little ?? true;
  const value = (n: number, type: 3 | 4): Field => {
    const data = new Uint8Array(type === 3 ? 2 : 4);
    if (type === 3) view(data).setUint16(0, n, little);
    else view(data).setUint32(0, n, little);
    return { type, count: 1, data };
  };
  const pick = (t: Tiff | undefined, fields: Map<number, Field> | undefined, tags: readonly number[]) =>
    t?.little === little
      ? tags.flatMap((tag): [number, Field][] => {
          const f = fields?.get(tag);
          return f && f.data.length <= 256 ? [[tag, f]] : [];
        })
      : [];

  const main = pick(from?.main, from?.main?.ifds[0], KEEP_MAIN);
  main.push([T.Orientation, value(orientation, 3)]);
  let second = new Uint8Array();
  if (from) {
    const exif = pick(from.settings, settingsOf(from.settings), KEEP_EXIF);
    exif.push(
      [T.ColorSpace, value(from.adobeRgb ? 0xffff : 1, 3)],
      [T.PixelX, value(from.width, 4)],
      [T.PixelY, value(from.height, 4)],
    );
    // The pointer has to be in place before the size is known, so lay out twice.
    main.push([T.ExifIfd, value(0, 4)]);
    const at = 8 + directory(main, 8, little).length;
    main.find(([tag]) => tag === T.ExifIfd)![1] = value(at, 4);
    second = new Uint8Array(directory(exif, at, little));
  }
  const first = directory(main, 8, little);
  const body = new Uint8Array(8 + first.length + second.length);
  body.set(little ? [0x49, 0x49, 42, 0, 8, 0, 0, 0] : [0x4d, 0x4d, 0, 42, 0, 0, 0, 8]);
  body.set(first, 8);
  body.set(second, 8 + first.length);
  return segment(0xe1, "Exif\0\0", body);
}

/** CR2 has the settings in a directory of their own, CR3 in a separate block. */
const settingsOf = (t: Tiff | undefined) => (t?.exif.size ? t.exif : t?.ifds[0]);

/**
 * A colour profile for Adobe RGB (1998), written from its published values.
 * Without one, programs take the numbers for sRGB and the colours come out dull.
 */
function adobeRgbProfile(): Uint8Array<ArrayBuffer> {
  const xyz = (x: number, y: number, z: number) => {
    const b = new Uint8Array(20);
    b.set([0x58, 0x59, 0x5a, 0x20]);
    [x, y, z].forEach((n, i) => view(b).setInt32(8 + i * 4, Math.round(n * 65536)));
    return b;
  };
  const say = (type: string, text: string, size: number, at: number) => {
    const b = new Uint8Array(size);
    for (let i = 0; i < 4; i++) b[i] = type.charCodeAt(i);
    for (let i = 0; i < text.length; i++) b[at + i] = text.charCodeAt(i);
    return b;
  };
  const name = "Compatible with Adobe RGB (1998)";
  const desc = say("desc", name, 12 + name.length + 1 + 78 + 1, 12);
  view(desc).setUint32(8, name.length + 1);
  const curve = say("curv", "", 16, 0);
  view(curve).setUint32(8, 1);
  view(curve).setUint16(12, 0x0233); // gamma 2.19921875
  const tags: [string, Uint8Array][] = [
    ["cprt", say("text", "No copyright, use freely", 36, 8)],
    ["desc", desc],
    ["wtpt", xyz(0.95045, 1, 1.08905)],
    ["rXYZ", xyz(0.60974, 0.31111, 0.01947)],
    ["gXYZ", xyz(0.20528, 0.62567, 0.06087)],
    ["bXYZ", xyz(0.14919, 0.06322, 0.74457)],
    ["rTRC", curve],
    ["gTRC", curve],
    ["bTRC", curve],
  ];
  const starts = new Map<Uint8Array, number>();
  let size = 128 + 4 + tags.length * 12;
  for (const [, body] of tags)
    if (!starts.has(body)) {
      starts.set(body, size);
      size += Math.ceil(body.length / 4) * 4;
    }
  const out = new Uint8Array(size);
  const v = view(out);
  const put = (at: number, s: string) => {
    for (let i = 0; i < s.length; i++) out[at + i] = s.charCodeAt(i);
  };
  v.setUint32(0, size);
  v.setUint32(8, 0x02100000); // version 2.1
  put(12, "mntrRGB XYZ ");
  [2026, 1, 1].forEach((n, i) => v.setUint16(24 + i * 2, n));
  put(36, "acsp");
  xyz(0.9642, 1, 0.82491).slice(8).forEach((x, i) => (out[68 + i] = x));
  v.setUint32(128, tags.length);
  tags.forEach(([tag, body], i) => {
    const at = starts.get(body)!;
    put(132 + i * 12, tag);
    v.setUint32(136 + i * 12, at);
    v.setUint32(140 + i * 12, body.length);
    out.set(body, at);
  });
  return out;
}

// ---- Entry point ------------------------------------------------------------

/** "2026:12:23 14:05:09" as the date a ZIP stores. */
function dosTime(t: Tiff | undefined): number {
  const f = settingsOf(t)?.get(T.DateTimeOriginal);
  const m = f && /^(\d{4}):(\d\d):(\d\d) (\d\d):(\d\d):(\d\d)/.exec(ascii(f.data, 0, 19));
  if (!m) return 0;
  const [y, mo, d, h, mi, s] = m.slice(1).map(Number);
  if (y < 1980 || y > 2107 || !mo || mo > 12 || !d || d > 31) return 0;
  return ((((y - 1980) << 25) | (mo << 21) | (d << 16) | (h << 11) | (mi << 5) | (s >> 1)) >>> 0);
}

export async function openRaw(file: Blob): Promise<RawPhoto> {
  if (!file.size) throw new RawError("EMPTY");
  const head = await read(file, 0, HEAD);
  if (isJpeg(head)) throw new RawError("IS_JPEG");
  if (ascii(head, 6, 8) === "HEAPCCDR") throw new RawError("OLD_CRW");
  const cr3 = ascii(head, 4, 8) === "ftypcrx ";
  if (!cr3 && ascii(head, 8, 2) !== "CR") throw new RawError("NOT_CANON");

  const found = cr3 ? await openCr3(file) : openCr2(head);
  const { main, settings, burst } = found;
  let cut = false;
  for (const picture of found.pictures) {
    if (picture.at + picture.size > file.size) {
      cut = true;
      continue;
    }
    const start = await read(file, picture.at, Math.min(picture.size, HEAD));
    const jpeg = readHeader(start);
    if (!jpeg) continue;

    const turned = (main && number(main, main.ifds[0], T.Orientation)) || 1;
    const orientation = turned <= 8 ? turned : 1;
    const sideways = orientation >= 5;
    const about = settings && settingsOf(settings);
    const full = {
      width: (settings && number(settings, about, T.PixelX)) || 0,
      height: (settings && number(settings, about, T.PixelY)) || 0,
    };
    const small = jpeg.width * jpeg.height < full.width * full.height * 0.8;
    // 65535 means "not sRGB", and Adobe RGB is the only other one Canon offers.
    const space = settings && number(settings, about, T.ColorSpace);
    const adobeRgb = space === 0xffff || space === 2;
    const seen = (w: number, h: number) =>
      sideways ? { width: h, height: w } : { width: w, height: h };

    return {
      ...seen(jpeg.width, jpeg.height),
      fullSize: small ? seen(full.width, full.height) : undefined,
      adobeRgb,
      burst,
      dosTime: dosTime(settings),
      thumb: found.thumb && (await smallCopy(file, found.thumb, orientation)),
      async save() {
        // Copied now, so the download still works once the card is taken out.
        const data = await read(file, picture.at + jpeg.end, picture.size - jpeg.end);
        if (data.length < picture.size - jpeg.end) throw new RawError("CUT_OFF");
        const parts: BlobPart[] = [
          Uint8Array.of(0xff, 0xd8),
          exifSegment(orientation, { main, settings, width: jpeg.width, height: jpeg.height, adobeRgb }),
        ];
        if (adobeRgb) parts.push(segment(0xe2, "ICC_PROFILE\0\x01\x01", adobeRgbProfile()));
        for (const { at, size } of jpeg.keep) parts.push(start.slice(at, at + size));
        // A preview box and some strips have padding after the end marker.
        let end = data.length;
        for (let i = data.length - 2; i >= 0 && i > data.length - 4096; i--)
          if (data[i] === 0xff && data[i + 1] === 0xd9) {
            end = i + 2;
            break;
          }
        parts.push(data.subarray(0, end));
        return new Blob(parts, { type: "image/jpeg" });
      },
    };
  }
  throw new RawError(cut ? "CUT_OFF" : "NO_JPG");
}

async function smallCopy(file: Blob, { at, size }: Range, orientation: number) {
  if (size > 1024 * 1024) return;
  const b = await read(file, at, size);
  if (!isJpeg(b)) return;
  return new Blob([b.subarray(0, 2), exifSegment(orientation), b.subarray(2)], { type: "image/jpeg" });
}
