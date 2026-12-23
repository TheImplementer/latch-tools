// The worker behind /tiff-to-jpg/ and /tiff-to-png/: reads TIFFs with tiff.ts
// and writes the JPG or PNG files. Decoding a large scan takes seconds of solid
// work, so none of it happens on the page's own thread.
//
// PNG is written by hand instead of through a canvas, for three reasons. A
// canvas premultiplies, so half-transparent colours come back slightly wrong,
// and PNG is here for exact copies. It has a size limit that a large scan can
// pass (16.7 million pixels on some iPhones). And it always writes full colour,
// where a black and white fax can be stored at one bit a pixel.

import {
  decodePage,
  openTiff,
  TiffError,
  type OtherFormat,
  type PageNotes,
  type TiffPage,
} from "./tiff";
import { LOAD_FAILED_MESSAGE, PartLoadError } from "./loadPart";

export type OutputFormat = "jpg" | "png";

export type Request =
  | { type: "inspect"; id: number; file: File }
  | {
      type: "convert";
      id: number;
      file: File;
      format: OutputFormat;
      /** 0 to 1, JPG only. */
      quality: number;
      /** "#rrggbb", shown through transparent areas in a JPG. */
      background: string;
    };

export interface Failure {
  code: string;
  message: string;
  /** What the file really is, if it isn't a TIFF. */
  kind?: OtherFormat;
}

export interface PageResult {
  blob: Blob;
  thumb: Blob;
  width: number;
  height: number;
  notes: PageNotes;
}

/** Every reply carries the id of the request it answers. */
export type Reply = { id: number } & (
  | { type: "opened"; pages: number; cutShort: boolean }
  | { type: "progress"; page: number; done: number }
  | { type: "page"; page: number; result: PageResult }
  | { type: "page-failed"; page: number; failure: Failure }
  | { type: "failed"; failure: Failure }
  | { type: "finished" }
);

const port = self as unknown as {
  postMessage(reply: Reply): void;
  onmessage: ((e: MessageEvent<Request>) => void) | null;
};

port.onmessage = ({ data }) => {
  const work = data.type === "inspect" ? inspect(data) : convert(data);
  work.catch((err) =>
    port.postMessage({ id: data.id, type: "failed", failure: explain(err) }),
  );
};

async function open(file: File) {
  return openTiff(new Uint8Array(await file.arrayBuffer()));
}

async function inspect({ id, file }: { id: number; file: File }) {
  const tiff = await open(file);
  const { cutShort } = tiff;
  port.postMessage({ id, type: "opened", pages: tiff.pages.length, cutShort });
}

async function convert(job: Extract<Request, { type: "convert" }>) {
  const { id, format } = job;
  const tiff = await open(job.file);
  const { cutShort } = tiff;
  port.postMessage({ id, type: "opened", pages: tiff.pages.length, cutShort });

  for (let page = 0; page < tiff.pages.length; page++) {
    let last = 0;
    const progress = (done: number) => {
      if (done - last < 0.02) return;
      last = done;
      port.postMessage({ id, type: "progress", page, done });
    };
    try {
      const decoded = await decodePage(tiff, page, (d) => progress(d * 0.6));
      // Before encodeJpg(), which paints the background into the pixels.
      const thumb = await makeThumb(decoded);
      const blob =
        format === "png"
          ? await encodePng(decoded, (d) => progress(0.6 + d * 0.4))
          : await encodeJpg(decoded, job.quality, job.background);
      const { width, height, notes } = decoded;
      const result = { blob, thumb, width, height, notes };
      port.postMessage({ id, type: "page", page, result });
    } catch (err) {
      port.postMessage({
        id,
        type: "page-failed",
        page,
        failure: explain(err),
      });
    }
  }
  port.postMessage({ id, type: "finished" });
}

function explain(err: unknown): Failure {
  if (err instanceof TiffError)
    return { code: err.code, message: err.message, kind: err.kind };
  // The JPEG decoder is fetched only for the TIFFs that need it.
  if (err instanceof PartLoadError)
    return { code: "LOAD_FAILED", message: LOAD_FAILED_MESSAGE };
  if (err instanceof EncodeError)
    return { code: err.code, message: err.message };
  // Asking for more memory than there is arrives as a RangeError.
  if (err instanceof RangeError) {
    return {
      code: "OUT_OF_MEMORY",
      message:
        "The picture is too big for the memory this browser has available. Closing other tabs, or using a computer instead of a phone, may help.",
    };
  }
  return {
    code: "CONVERT_FAILED",
    message:
      "Something went wrong while converting it. The file may be damaged.",
  };
}

class EncodeError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

const joinBytes = (parts: ArrayLike<number>[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

const latin1 = (s: string) => Array.from(s, (c) => c.charCodeAt(0));

// ---- JPG -----------------------------------------------------------------

async function encodeJpg(
  page: TiffPage,
  quality: number,
  background: string,
): Promise<Blob> {
  const { width, height, rgba } = page;
  if (page.hasAlpha) flatten(rgba, background);
  const tooBig = () =>
    new EncodeError(
      "TOO_BIG_FOR_JPG",
      `At ${width} × ${height} pixels, this picture is bigger than this browser can save as a JPG. TIFF to PNG can take larger ones.`,
    );
  if (width > 65535 || height > 65535) throw tooBig();
  if (typeof OffscreenCanvas === "undefined") {
    throw new EncodeError(
      "BROWSER_TOO_OLD",
      "This browser is missing a feature the converter needs. Updating it to the latest version should fix that.",
    );
  }

  let blob: Blob;
  try {
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext("2d")!;
    ctx.putImageData(new ImageData(rgba, width, height), 0, 0);
    // Past its size limit a canvas doesn't complain, it stays blank, and the
    // JPG would be blank too. Read the last pixel back to be sure.
    const last = ctx.getImageData(width - 1, height - 1, 1, 1).data;
    if (last.some((v, i) => v !== rgba[rgba.length - 4 + i])) throw tooBig();
    blob = await canvas.convertToBlob({ type: "image/jpeg", quality });
  } catch (err) {
    if (err instanceof EncodeError) throw err;
    throw tooBig();
  }
  if (blob.type !== "image/jpeg") throw tooBig();
  return new Blob(
    jpegWithHeader(new Uint8Array(await blob.arrayBuffer()), page),
    { type: "image/jpeg" },
  );
}

function flatten(px: Uint8ClampedArray, background: string): void {
  const bg = [1, 3, 5].map((i) => parseInt(background.slice(i, i + 2), 16));
  for (let i = 0; i < px.length; i += 4) {
    const a = px[i + 3];
    if (a === 255) continue;
    for (let k = 0; k < 3; k++)
      px[i + k] = (px[i + k] * a + bg[k] * (255 - a)) / 255;
    px[i + 3] = 255;
  }
}

/**
 * Give the JPG the TIFF's resolution and colour profile. Without the first, a
 * program that lays pictures out by their dpi shows a scanned letter several
 * times too big. Without the second, an Adobe RGB photo looks washed out.
 * Header segments of the same kinds written by the browser are replaced.
 */
function jpegWithHeader(
  jpg: Uint8Array<ArrayBuffer>,
  page: TiffPage,
): Uint8Array<ArrayBuffer>[] {
  const profile = page.icc?.space === "RGB" ? page.icc.bytes : undefined;
  let at = 2;
  const kept: Uint8Array<ArrayBuffer>[] = [];
  while (jpg[at] === 0xff && jpg[at + 1] >= 0xe0 && jpg[at + 1] <= 0xef) {
    const end = at + 2 + ((jpg[at + 2] << 8) | jpg[at + 3]);
    const marker = jpg[at + 1];
    if (marker > 0xe2 || (marker === 0xe2 && !profile))
      kept.push(jpg.subarray(at, end));
    at = end;
  }
  const [x, y] = (page.dpi ?? [1, 1]).map((d) =>
    Math.min(65535, Math.max(1, Math.round(d))),
  );
  const unit = page.dpi ? 1 : 0;
  const head: ArrayLike<number>[] = [
    [0xff, 0xd8, 0xff, 0xe0, 0, 16, ...latin1("JFIF\0"), 1, 1, unit],
    [x >> 8, x & 255, y >> 8, y & 255, 0, 0],
  ];
  if (profile) {
    const room = 65519;
    const count = Math.ceil(profile.length / room);
    for (let i = 0; i < count && count < 256; i++) {
      const part = profile.subarray(i * room, (i + 1) * room);
      const size = part.length + 16;
      head.push([0xff, 0xe2, size >> 8, size & 255]);
      head.push([...latin1("ICC_PROFILE\0"), i + 1, count], part);
    }
  }
  return [joinBytes(head), ...kept, jpg.subarray(at)];
}

// ---- PNG -----------------------------------------------------------------

let crcTable: Uint32Array | undefined;
function crc32(parts: Uint8Array[]): number {
  crcTable ??= Uint32Array.from({ length: 256 }, (_, n) => {
    for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
    return n;
  });
  let c = 0xffffffff;
  for (const p of parts)
    for (let i = 0; i < p.length; i++)
      c = crcTable[(c ^ p[i]) & 255] ^ (c >>> 8);
  return ~c >>> 0;
}

const u32 = (n: number) => [n >>> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255];

function chunk(type: string, body: Uint8Array<ArrayBuffer>) {
  const name = Uint8Array.from(latin1(type));
  return [
    Uint8Array.from(u32(body.length)),
    name,
    body,
    Uint8Array.from(u32(crc32([name, body]))),
  ];
}

async function deflate(
  feed: (write: (b: Uint8Array<ArrayBuffer>) => Promise<void>) => Promise<void>,
): Promise<Uint8Array<ArrayBuffer>> {
  const stream = new CompressionStream("deflate");
  const out = new Response(stream.readable).arrayBuffer();
  const writer = stream.writable.getWriter();
  await feed((b) => writer.write(b));
  await writer.close();
  return new Uint8Array(await out);
}

/** The smallest PNG layout that holds these pixels exactly. */
function pngLayout({ rgba, hasAlpha, icc }: TiffPage) {
  let grey = true;
  let bilevel = !hasAlpha;
  for (let i = 0; i < rgba.length && grey; i += 4) {
    const v = rgba[i];
    if (v !== rgba[i + 1] || v !== rgba[i + 2]) grey = false;
    else if (v !== 0 && v !== 255) bilevel = false;
  }
  // A colour profile has to match: an RGB one can't sit in a grey PNG.
  if (icc?.space === "RGB") grey = false;
  if (grey && bilevel) return { bits: 1, type: 0, channels: [0] };
  if (grey)
    return hasAlpha
      ? { bits: 8, type: 4, channels: [0, 3] }
      : { bits: 8, type: 0, channels: [0] };
  return hasAlpha
    ? { bits: 8, type: 6, channels: [0, 1, 2, 3] }
    : { bits: 8, type: 2, channels: [0, 1, 2] };
}

async function encodePng(
  page: TiffPage,
  onProgress?: (done: number) => void,
): Promise<Blob> {
  const { width, height, rgba, icc, dpi } = page;
  const { bits, type, channels } = pngLayout(page);
  const bpp = channels.length;
  const rowBytes = Math.ceil((width * bits * bpp) / 8);

  const idat = await deflate(async (write) => {
    // The row above, with bpp zeroes in front so "left of" always exists.
    let above = new Uint8Array(rowBytes + bpp);
    let row = new Uint8Array(rowBytes + bpp);
    const trial = Array.from({ length: 4 }, () => new Uint8Array(rowBytes));
    const batchRows = Math.max(1, Math.floor(1_000_000 / (rowBytes + 1)));

    for (let y0 = 0; y0 < height; y0 += batchRows) {
      const rows = Math.min(batchRows, height - y0);
      const batch = new Uint8Array(rows * (rowBytes + 1));
      for (let r = 0; r < rows; r++) {
        let from = (y0 + r) * width * 4;
        const at = r * (rowBytes + 1);
        if (bits === 1) {
          for (let x = 0; x < width; x++, from += 4)
            if (rgba[from]) batch[at + 1 + (x >> 3)] |= 128 >> (x & 7);
          continue;
        }
        for (let o = bpp; o < row.length; from += 4)
          for (const c of channels) row[o++] = rgba[from + c];
        const best = filterRow(row, above, bpp, trial);
        batch[at] = [0, 1, 2, 4][best];
        batch.set(trial[best], at + 1);
        [above, row] = [row, above];
      }
      await write(batch);
      onProgress?.((y0 + rows) / height);
    }
  });

  const parts = [
    Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a),
    ...chunk(
      "IHDR",
      Uint8Array.of(...u32(width), ...u32(height), bits, type, 0, 0, 0),
    ),
  ];
  if (icc) {
    const packed = await deflate((write) => write(icc.bytes));
    parts.push(
      ...chunk("iCCP", joinBytes([latin1("ICC profile\0\0"), packed])),
    );
  }
  if (dpi) {
    const perMetre = dpi.map((d) => Math.round(d / 0.0254));
    parts.push(
      ...chunk(
        "pHYs",
        Uint8Array.of(...u32(perMetre[0]), ...u32(perMetre[1]), 1),
      ),
    );
  }
  parts.push(...chunk("IDAT", idat), ...chunk("IEND", new Uint8Array(0)));
  return new Blob(parts, { type: "image/png" });
}

/**
 * Try the filters none, left, above and Paeth on a row, and return the one with
 * the smallest values, which is the usual guess at what compresses best.
 */
function filterRow(
  row: Uint8Array,
  above: Uint8Array,
  bpp: number,
  trial: Uint8Array[],
): number {
  const [none, left, up, paeth] = trial;
  let s0 = 0;
  let s1 = 0;
  let s2 = 0;
  let s3 = 0;
  // Distance from zero of a byte read as signed.
  const cost = (v: number) => (v < 128 ? v : 256 - v);
  for (let i = bpp, o = 0; i < row.length; i++, o++) {
    const v = row[i];
    const a = row[i - bpp];
    const b = above[i];
    const c = above[i - bpp];
    const pa = Math.abs(b - c);
    const pb = Math.abs(a - c);
    const pc = Math.abs(a + b - 2 * c);
    const p = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
    s0 += cost((none[o] = v));
    s1 += cost((left[o] = (v - a) & 255));
    s2 += cost((up[o] = (v - b) & 255));
    s3 += cost((paeth[o] = (v - p) & 255));
  }
  const sums = [s0, s1, s2, s3];
  return sums.indexOf(Math.min(...sums));
}

// ---- Thumbnail -----------------------------------------------------------

/**
 * A small preview for the results list. Showing the finished files there would
 * have the browser decode every full-size page of a long scan at once.
 */
async function makeThumb(page: TiffPage): Promise<Blob> {
  const scale = Math.min(1, 96 / Math.max(page.width, page.height));
  const width = Math.max(1, Math.round(page.width * scale));
  const height = Math.max(1, Math.round(page.height * scale));
  const rgba = new Uint8ClampedArray(width * height * 4);
  // Average a grid of samples for each pixel. One sample would turn text to dust.
  const grid = Math.min(8, Math.ceil(1 / scale));
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const sum = [0, 0, 0, 0];
      for (let gy = 0; gy < grid; gy++) {
        const sy = Math.floor(((y + (gy + 0.5) / grid) * page.height) / height);
        for (let gx = 0; gx < grid; gx++) {
          const sx = Math.floor(((x + (gx + 0.5) / grid) * page.width) / width);
          const i = (sy * page.width + sx) * 4;
          const a = page.rgba[i + 3];
          for (let k = 0; k < 3; k++) sum[k] += page.rgba[i + k] * a;
          sum[3] += a;
        }
      }
      const o = (y * width + x) * 4;
      for (let k = 0; k < 3; k++) rgba[o + k] = sum[3] ? sum[k] / sum[3] : 0;
      rgba[o + 3] = sum[3] / (grid * grid);
    }
  }
  const small = { width, height, rgba, hasAlpha: page.hasAlpha, notes: {} };
  return encodePng({ ...small, icc: page.icc });
}
