// Photos with known metadata, written byte by byte. Building them here rather
// than with an image library means each test knows exactly which block holds
// which value, and can break one on purpose.

import sharp from "sharp";

// ---- TIFF / EXIF ------------------------------------------------------------

type Value = [type: number, count: number, data: Buffer];
type Tags = Record<number, Value>;

export const str = (s: string): Value => {
  const b = Buffer.from(s + "\0", "utf8");
  return [2, b.length, b];
};
export const short = (n: number): Value => {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(n);
  return [3, 1, b];
};
const long = (n: number): Value => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return [4, 1, b];
};
export const ratio = (...pairs: [number, number][]): Value => {
  const b = Buffer.alloc(pairs.length * 8);
  pairs.forEach(([a, c], i) => {
    b.writeUInt32BE(a, i * 8);
    b.writeUInt32BE(c, i * 8 + 4);
  });
  return [5, pairs.length, b];
};
export const raw = (b: Buffer): Value => [7, b.length, b];
const byte = (n: number): Value => [1, 1, Buffer.from([n])];

function ifd(tags: Tags, base: number, next = 0): Buffer {
  const entries = Object.entries(tags)
    .map(([t, v]) => [Number(t), ...v] as const)
    .sort((a, b) => a[0] - b[0]);
  const head = Buffer.alloc(2 + 12 * entries.length + 4);
  head.writeUInt16BE(entries.length);
  const tail: Buffer[] = [];
  let at = base + head.length;
  entries.forEach(([tag, type, count, data], i) => {
    const p = 2 + 12 * i;
    head.writeUInt16BE(tag, p);
    head.writeUInt16BE(type, p + 2);
    head.writeUInt32BE(count, p + 4);
    if (data.length <= 4) data.copy(head, p + 8);
    else {
      head.writeUInt32BE(at, p + 8);
      const padded = data.length % 2 ? Buffer.concat([data, Buffer.alloc(1)]) : data;
      tail.push(padded);
      at += padded.length;
    }
  });
  head.writeUInt32BE(next, 2 + 12 * entries.length);
  return Buffer.concat([head, ...tail]);
}

export interface ExifSpec {
  ifd0?: Tags;
  exif?: Tags;
  gps?: Tags;
  thumbnail?: Buffer;
}

/** A bare TIFF structure: what every format wraps in its own way. */
export function exifBlock({ ifd0 = {}, exif = {}, gps, thumbnail }: ExifSpec): Buffer {
  const build = (exifAt: number, gpsAt: number, next: number) =>
    ifd({ ...ifd0, 0x8769: long(exifAt), ...(gps ? { 0x8825: long(gpsAt) } : {}) } as Tags, 8, next);
  const exifAt = 8 + build(0, 0, 0).length;
  const exifIfd = ifd(exif, exifAt);
  const gpsAt = exifAt + exifIfd.length;
  const gpsIfd = gps ? ifd(gps, gpsAt) : Buffer.alloc(0);
  const nextAt = gpsAt + gpsIfd.length;
  const parts = [
    Buffer.from([0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8]),
    build(exifAt, gpsAt, thumbnail ? nextAt : 0),
    exifIfd,
    gpsIfd,
  ];
  if (thumbnail) {
    const t = (at: number) => ifd({ 0x103: short(6), 0x201: long(at), 0x202: long(thumbnail.length) }, nextAt);
    parts.push(t(nextAt + t(0).length), thumbnail);
  }
  return Buffer.concat(parts);
}

/** 51.5 N, 0.125 W, 35 m up. Every value is distinctive enough to search for. */
export const FULL: ExifSpec = {
  ifd0: {
    0x10e: str("Planted caption"),
    0x10f: str("TestCam"),
    0x110: str("Model Zed"),
    0x112: short(1),
    0x131: str("EditorSoft 1.2"),
    0x132: str("2026:12:01 10:11:12"),
    0x13b: str("Zoë Planted"),
  },
  exif: {
    0x829a: ratio([1, 125]),
    0x829d: ratio([18, 10]),
    0x8827: short(200),
    0x9003: str("2026:11:30 23:08:07"),
    0x9011: str("+02:00"),
    0x920a: ratio([26, 1]),
    0xa431: str("SERIAL-12345"),
    0xa434: str("Lens 26mm"),
  },
  gps: {
    1: str("N"),
    2: ratio([51, 1], [30, 1], [0, 1]),
    3: str("W"),
    4: ratio([0, 1], [7, 1], [30, 1]),
    5: byte(0),
    6: ratio([35, 1]),
    7: ratio([21, 1], [8, 1], [7, 1]),
    0x1d: str("2026:11:30"),
  },
};

export const userComment = (s: string): Value =>
  raw(Buffer.concat([Buffer.from("UNICODE\0"), Buffer.from(s, "utf16le").swap16()]));

// ---- XMP and IPTC -----------------------------------------------------------

export const xmp = (attrs: string, children = "") =>
  `<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/">` +
  `<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about="" ` +
  `xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmlns:tiff="http://ns.adobe.com/tiff/1.0/" ` +
  `xmlns:exif="http://ns.adobe.com/exif/1.0/" xmlns:dc="http://purl.org/dc/elements/1.1/" ` +
  `xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/" xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/" ` +
  `xmlns:stEvt="http://ns.adobe.com/xap/1.0/sType/ResourceEvent#" ` +
  `xmlns:mwg-rs="http://www.metadataworkinggroup.com/schemas/regions/" ${attrs}>${children}` +
  `</rdf:Description></rdf:RDF></x:xmpmeta><?xpacket end="w"?>`;

/** IPTC inside the Photoshop block a JPEG carries it in. */
export function iptc(values: Record<number, string>): Buffer {
  const sets = Object.entries(values).map(([tag, v]) => {
    const b = Buffer.from(v, "utf8");
    return Buffer.concat([Buffer.from([0x1c, 2, Number(tag), b.length >> 8, b.length & 255]), b]);
  });
  const data = Buffer.concat(sets);
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  return Buffer.concat([
    Buffer.from("Photoshop 3.0\0" + "8BIM\x04\x04\0\0", "latin1"),
    len,
    data,
    Buffer.alloc(data.length % 2),
  ]);
}

// ---- Pictures ---------------------------------------------------------------

const picture = (alpha = false) =>
  sharp({
    create: {
      width: 64,
      height: 48,
      channels: alpha ? 4 : 3,
      background: alpha ? { r: 200, g: 40, b: 40, alpha: 0 } : { r: 200, g: 40, b: 40 },
    },
  });
export const plainJpeg = () => picture().jpeg().toBuffer();
export const plainPng = () => picture().png().toBuffer();
export const plainTiff = () => picture().tiff().toBuffer();
export const clearWebp = () => picture(true).webp().toBuffer();

// ---- Containers -------------------------------------------------------------

const segment = (marker: number, body: Buffer) => {
  const head = Buffer.from([0xff, marker, 0, 0]);
  head.writeUInt16BE(body.length + 2, 2);
  return Buffer.concat([head, body]);
};

export interface Blocks {
  exif?: Buffer;
  xmp?: string;
  iptc?: Buffer;
  /** Extra JPEG segments: [marker, body]. */
  extra?: [number, Buffer][];
}

export async function jpeg({ exif, xmp: x, iptc: i, extra = [] }: Blocks): Promise<Buffer> {
  const base = await plainJpeg();
  const segs: Buffer[] = [];
  if (exif) segs.push(segment(0xe1, Buffer.concat([Buffer.from("Exif\0\0"), exif])));
  if (x) segs.push(segment(0xe1, Buffer.from("http://ns.adobe.com/xap/1.0/\0" + x)));
  if (i) segs.push(segment(0xed, i));
  for (const [m, b] of extra) segs.push(segment(m, b));
  return Buffer.concat([base.subarray(0, 2), ...segs, base.subarray(2)]);
}

function crc32(b: Buffer): number {
  let c = ~0;
  for (const x of b) {
    c ^= x;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
  }
  return ~c >>> 0;
}
export function pngChunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), body.length + 4);
  return out;
}
/** Chunks go straight after the 33 bytes of signature and header. */
export async function png(...chunks: Buffer[]): Promise<Buffer> {
  const base = await plainPng();
  return Buffer.concat([base.subarray(0, 33), ...chunks, base.subarray(33)]);
}
export const pngXmp = (x: string) =>
  pngChunk("iTXt", Buffer.concat([Buffer.from("XML:com.adobe.xmp\0\0\0\0\0", "latin1"), Buffer.from(x)]));

export async function webp({ exif, xmp: x }: Blocks): Promise<Buffer> {
  const base = await clearWebp();
  const chunk = (type: string, data: Buffer) => {
    const h = Buffer.alloc(8);
    h.write(type, "latin1");
    h.writeUInt32LE(data.length, 4);
    return Buffer.concat([h, data, Buffer.alloc(data.length % 2)]);
  };
  const vp8x = Buffer.alloc(10);
  vp8x[0] = 0x10 | (exif ? 8 : 0) | (x ? 4 : 0);
  vp8x.writeUIntLE(63, 4, 3);
  vp8x.writeUIntLE(47, 7, 3);
  // Keep the picture chunks, drop whatever extended header sharp wrote.
  let at = 12;
  const picked: Buffer[] = [];
  while (at + 8 <= base.length) {
    const len = base.readUInt32LE(at + 4);
    const end = at + 8 + len + (len % 2);
    if (base.toString("latin1", at, at + 4) !== "VP8X") picked.push(base.subarray(at, end));
    at = end;
  }
  const body = Buffer.concat([
    Buffer.from("WEBP"),
    chunk("VP8X", vp8x),
    ...picked,
    ...(exif ? [chunk("EXIF", exif)] : []),
    ...(x ? [chunk("XMP ", Buffer.from(x))] : []),
  ]);
  const head = Buffer.alloc(8);
  head.write("RIFF");
  head.writeUInt32LE(body.length, 4);
  return Buffer.concat([head, body]);
}

/**
 * The parts of a HEIC or AVIF that describe its contents, with no picture.
 * `brands` can be as long as the ones newer phones write: past 50 bytes of
 * ftyp, exifr refuses the file.
 */
export function heif({ exif, xmp: x }: Blocks, brands = "heicmif1heic"): Buffer {
  const box = (type: string, ...parts: Buffer[]) => {
    const body = Buffer.concat(parts);
    const h = Buffer.alloc(8);
    h.writeUInt32BE(body.length + 8);
    h.write(type, 4, "latin1");
    return Buffer.concat([h, body]);
  };
  const u16 = (n: number) => Buffer.from([n >> 8, n & 255]);
  const u32 = (n: number) => {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(n);
    return b;
  };
  const items: { id: number; infe: Buffer; data: Buffer }[] = [];
  const add = (id: number, tail: string, data: Buffer) =>
    items.push({
      id,
      data,
      infe: box("infe", Buffer.from([2, 0, 0, 0]), u16(id), u16(0), Buffer.from(tail, "latin1")),
    });
  if (exif) add(7, "Exif\0", Buffer.concat([u32(6), Buffer.from("Exif\0\0"), exif]));
  if (x) add(8, "mime\0application/rdf+xml\0", Buffer.from(x));

  const ftyp = box("ftyp", Buffer.from(brands.slice(0, 4) + "\0\0\0\0" + brands.slice(4), "latin1"));
  const meta = (dataAt: number) => {
    let at = dataAt;
    const locs = items.map(({ id, data }) => {
      const loc = Buffer.concat([u16(id), u16(0), u16(0), u16(1), u32(at), u32(data.length)]);
      at += data.length;
      return loc;
    });
    return box(
      "meta",
      u32(0),
      box("hdlr", u32(0), u32(0), Buffer.from("pict"), Buffer.alloc(13)),
      box("iinf", u32(0), u16(items.length), ...items.map((i) => i.infe)),
      box("iloc", Buffer.from([1, 0, 0, 0, 0x44, 0]), u16(items.length), ...locs),
    );
  };
  const mdatAt = ftyp.length + meta(0).length + 8;
  return Buffer.concat([ftyp, meta(mdatAt), box("mdat", ...items.map((i) => i.data))]);
}
