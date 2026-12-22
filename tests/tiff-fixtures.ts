// TIFFs for the TIFF converters' tests. buildTiff() writes the container by
// hand, so a test can ask for any layout: byte order, tiles, separate planes,
// odd depths, flags, broken pointers. Ordinary files come from sharp (libtiff)
// in the tests themselves. The three fax encodings sharp can't write were made
// once with libtiff 4.7.1 (through Pillow) and are stored below.

import { deflateSync } from "node:zlib";

export interface PageSpec {
  width: number;
  height: number;
  /** Raw value of sample s at x, y, before any packing. */
  value: (x: number, y: number, s: number) => number;
  bits?: number;
  samples?: number;
  photometric: number;
  /** 1 none (default), 8 deflate, 32773 PackBits. */
  compression?: number;
  predictor?: boolean;
  rowsPerStrip?: number;
  tile?: [number, number];
  planar?: boolean;
  /** Ready-made strips, used instead of `value`. */
  strips?: Uint8Array[];
  /** Any other tags as [tag, type, values]. Rationals are [n, d] flattened. */
  tags?: [number, number, number[]][];
  /** Leave these tags out. */
  omit?: number[];
}

export interface TiffSpec {
  big?: boolean;
  pages: PageSpec[];
  /** Nested pictures of the first page (SubIFDs). */
  nested?: PageSpec[];
  /** Point the last page at another page that isn't there. */
  dangling?: boolean;
}

export const SHORT = 3;
export const LONG = 4;
export const RATIONAL = 5;
const SIZE: Record<number, number> = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 4, 7: 1 };

function packBits(src: Uint8Array): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < src.length; ) {
    let n = 1;
    while (n < 128 && src[i + n] === src[i] && i + n < src.length) n++;
    if (n > 1) out.push(257 - n, src[i]);
    else out.push(0, src[i]);
    i += n;
  }
  return Uint8Array.from(out);
}

/** One strip or tile, packed the way TIFF stores it. */
function segment(
  p: PageSpec,
  big: boolean,
  x0: number,
  y0: number,
  w: number,
  h: number,
  planes: number[],
): Uint8Array {
  const bits = p.bits ?? 8;
  const rowBytes = Math.ceil((w * bits * planes.length) / 8);
  const out = new Uint8Array(rowBytes * h);
  const max = 2 ** bits;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      planes.forEach((s, k) => {
        const inside = x0 + x < p.width && y0 + y < p.height;
        const at = (px: number) => p.value(px, y0 + y, s);
        let v = inside ? at(x0 + x) : 0;
        if (p.predictor) {
          const prev = x > 0 && x0 + x - 1 < p.width ? at(x0 + x - 1) : 0;
          v = ((((inside ? v : 0) - (x > 0 ? prev : 0)) % max) + max) % max;
        }
        const i = x * planes.length + k;
        const o = y * rowBytes;
        if (bits === 16) {
          out[o + i * 2] = big ? v >> 8 : v;
          out[o + i * 2 + 1] = big ? v : v >> 8;
        } else if (bits === 32) {
          new DataView(out.buffer).setFloat32(o + i * 4, v, !big);
        } else {
          const bit = i * bits;
          out[o + (bit >> 3)] |= v << (8 - bits - (bit & 7));
        }
      });
    }
  }
  if (p.compression === 8) return new Uint8Array(deflateSync(out));
  if (p.compression === 32773) return packBits(out);
  return out;
}

export function buildTiff(spec: TiffSpec): Buffer {
  const big = spec.big ?? false;
  const chunks: Uint8Array[] = [];
  let size = 8;
  const add = (b: Uint8Array) => {
    if (size & 1) {
      chunks.push(new Uint8Array(1));
      size++;
    }
    const at = size;
    chunks.push(b);
    size += b.length;
    return at;
  };
  const pack = (type: number, values: number[]) => {
    const b = new Uint8Array(SIZE[type] * values.length);
    const v = new DataView(b.buffer);
    values.forEach((n, i) => {
      if (SIZE[type] === 1) b[i] = n;
      else if (SIZE[type] === 2) v.setUint16(i * 2, n, !big);
      else v.setUint32(i * 4, n, !big);
    });
    return b;
  };

  /** Write a page; returns where it is and where its "next" pointer sits. */
  const page = (p: PageSpec, extra: PageSpec["tags"] = []) => {
    const n = p.samples ?? 1;
    const all = Array.from({ length: n }, (_, i) => i);
    const parts: Uint8Array[] = [];
    if (p.strips) parts.push(...p.strips);
    else {
      const [w, h] = p.tile ?? [p.width, p.rowsPerStrip ?? p.height];
      for (const planes of p.planar ? all.map((s) => [s]) : [all])
        for (let y = 0; y < p.height; y += h)
          for (let x = 0; x < p.width; x += w)
            parts.push(
              segment(
                p,
                big,
                x,
                y,
                w,
                p.tile ? h : Math.min(h, p.height - y),
                planes,
              ),
            );
    }
    const at = parts.map(add);
    const counts = parts.map((b) => b.length);
    const tags = new Map<number, [number, number[]]>([
      [256, [LONG, [p.width]]],
      [257, [LONG, [p.height]]],
      [258, [SHORT, all.map(() => p.bits ?? 8)]],
      [259, [SHORT, [p.compression ?? 1]]],
      [262, [SHORT, [p.photometric]]],
      [277, [SHORT, [n]]],
      [p.tile ? 324 : 273, [LONG, at]],
      [p.tile ? 325 : 279, [LONG, counts]],
    ]);
    if (p.tile) {
      tags.set(322, [LONG, [p.tile[0]]]);
      tags.set(323, [LONG, [p.tile[1]]]);
    } else tags.set(278, [LONG, [p.rowsPerStrip ?? p.height]]);
    if (p.planar) tags.set(284, [SHORT, [2]]);
    if (p.predictor) tags.set(317, [SHORT, [2]]);
    for (const [tag, type, values] of [...extra, ...(p.tags ?? [])])
      tags.set(tag, [type, values]);
    for (const tag of p.omit ?? []) tags.delete(tag);

    const sorted = [...tags].sort((a, b) => a[0] - b[0]);
    const entries = sorted.map(([tag, [type, values]]) => {
      const body = pack(type, values);
      const e = new Uint8Array(12);
      const v = new DataView(e.buffer);
      v.setUint16(0, tag, !big);
      v.setUint16(2, type, !big);
      v.setUint32(
        4,
        type === RATIONAL ? values.length / 2 : values.length,
        !big,
      );
      if (body.length <= 4) e.set(body, 8);
      else v.setUint32(8, add(body), !big);
      return e;
    });
    const ifd = new Uint8Array(2 + entries.length * 12 + 4);
    new DataView(ifd.buffer).setUint16(0, entries.length, !big);
    entries.forEach((e, i) => ifd.set(e, 2 + i * 12));
    const start = add(ifd);
    return { start, next: start + ifd.length - 4 };
  };

  const nested = (spec.nested ?? []).map((p) => page(p).start);
  const written = spec.pages.map((p, i) =>
    page(p, i === 0 && nested.length ? [[330, LONG, nested]] : []),
  );
  const out = Buffer.concat([new Uint8Array(8), ...chunks]);
  const v = new DataView(out.buffer, out.byteOffset);
  out.write(big ? "MM" : "II", 0, "latin1");
  v.setUint16(2, 42, !big);
  v.setUint32(4, written[0].start, !big);
  written.forEach((p, i) => {
    const next =
      written[i + 1]?.start ?? (spec.dangling ? out.length + 999 : 0);
    v.setUint32(p.next, next, !big);
  });
  return out;
}

/** Tag shorthand. */
export const tag = {
  orientation: (n: number): [number, number, number[]] => [274, SHORT, [n]],
  extra: (...n: number[]): [number, number, number[]] => [338, SHORT, n],
  subfile: (n: number): [number, number, number[]] => [254, LONG, [n]],
  dpi: (x: number, y: number): [number, number, number[]][] => [
    [282, RATIONAL, [x, 1]],
    [283, RATIONAL, [y, 1]],
    [296, SHORT, [2]],
  ],
};

/** A repeatable, uneven texture: ramps with a few hard edges. */
export const texture = (x: number, y: number, s: number) =>
  (x * 7 + y * 13 * (s + 1) + ((x >> 3) ^ (y >> 2)) * 31 + s * 60) & 255;

/** Black-on-white marks with runs of every length up to the page width. */
export function faxInk(x: number, y: number): 0 | 1 {
  if (y % 16 < 4) return 0;
  if (y % 50 === 49) return x < y * 3 ? 1 : 0;
  return (Math.floor((x * (3 + (y % 7))) / 40) + (y >> 3)) % 5 === 0 ||
    Math.abs(x - y * 2) < 9
    ? 1
    : 0;
}

/** faxInk() at the given size, in fax encodings sharp has no option for. */
export const FAXES: Record<
  string,
  { width: number; height: number; tiff: Buffer }
> = {
  mh: {
    width: 240,
    height: 64,
    tiff: Buffer.from(
      "SUkqADQDAAA1DJBkNQyQZDUMkGQ1DJBkrD8CjAUcCjAUcCjgb8CjjBhYGjA0YGjA0YGjA0YGjA0YEC/YEWBGAxgEWBFgRYEYDGARYIAICoGBwGBvoGUANRawwcGw4NhwbDg2ADUJWcwapg1TBqmDVMGqYDUODDK8Mvgy/DK8Mvgy/IA1B6w2cDfgUcCjAUcCjAUcFDUF6w+BowNGBowNGBowNGBowMA1Ais8AiwIsCMBjAIsCLAiwIwGADUNFYMBgb6Abhg2ADUG9aODYcGw4NhwbDUMkGQ1DJBkNQyQZDUMkGQ1B7B6xMBjAIsCLAjAYwCLAiwIsDUNIQBuGBwGBuA1BoCBlnBsODYcGw41AvMqxJg1TBqmDVMGqYo1B+DRWCjwy+DL8Mrwy+DQNQ/A3GBOBRgKOBRgKOBRwNw1CYGjGXDRgaMDRgaMDRgaMDRgNRMAiwlYJYEYDGARYEWBGAxgEWw1DLDFrDNDA30A3DA1DQcNFccGw4NhwbDhADUF5hmVhlzBqmDVMGqYLjUH4MtQJ4ZfBl+GV4ZfBoA1DJBkNQyQZDUMkGQ1DJBkNQhwbC4ZpwbDg2HDQDUWYNUwlZzBqmDVMGqYFzUfhleGysG/hleGXwZfhlA1LgUYCjlWfA34FHAowFHAowDA0YGjAYrC4GjA0YGjA0YGjAjAIsCLAjMQBFgRYEWBGAxgEWCA0A3Jg2hgb6BlADg2HAiszg2HBsODQJg1TBqrBRMGqYNUwajwy+DL8WteGXwZfhleGXzgUcCjA2Vg+Ao4FHA34FHGwNGBowNGEMDRgaMDRgaMDRgQNQyQZDUMkGQ1DJBkNQyQZDUMvwyvDLGA/hleGXwZfkA1BRwKOBvwesFGAo4FGAo4KDUNGBowNGBoB2BowNGBowNGBgA1AjAYwCLAiwSsJgEWBFgRYEYDADUGzQFKsDcMDcA1BoODYcF6xnBsODYcNQLzBqmDUXDPMGqYNUxQNQ0eGXwZfgvWGXwZfhleCDUCMBRwKMBR1XcDfgUcCjAYNQxgaMDRgaMDPWJgaMDRgaMDQDUHsCLAjAYwCLErB8BjAIsCLAiwNQbNANzAa4YG4AkAAAEDAAEAAADwAAAAAQEDAAEAAABAAAAAAgEDAAEAAAABAAAAAwEDAAEAAAACAAAABgEDAAEAAAABAAAAEQEEAAEAAAAIAAAAFgEDAAEAAABAAAAAFwEEAAEAAAAsAwAAHAEDAAEAAAABAAAAAAAAAA==",
      "base64",
    ),
  },
  "g3-1d": {
    width: 240,
    height: 64,
    tiff: Buffer.from(
      "SUkqAIADAAAAE1DJBkABNQyQZAATUMkGQAE1DJBkABrD8CjAUcCjAUcCjgb8CjjABGFgaMDRgaMDRgaMDRgaMDRgQAEv2BFgRgMYBFgRYEWBGAxgEWCAAhAVAwOAwN9AygATUWsMHBsODYcGw4NgAJqErOYNUwapg1TBqmDVMAE1DgwyvDL4MvwyvDL4MvyABNQesNnA34FHAowFHAowFHBQATUF6w+BowNGBowNGBowNGBowMAAmoEVngEWBFgRgMYBFgRYEWBGAwACahorBgMDfQDcMGwAE1BvWjg2HBsODYcGwAE1DJBkABNQyQZAATUMkGQAE1DJBkABNQewesTAYwCLAiwIwGMAiwIsCLABNQ0hAG4YHAYG4AJqDQEDLODYcGw4NhwATUC8yrEmDVMGqYNUwapigAmoPwaKwUeGXwZfhleGXwaAATUPwNxgTgUYCjgUYCjgUcDcAE1CYGjGXDRgaMDRgaMDRgaMDRgAJqJgEWErBLAjAYwCLAiwIwGMAi2ACahlhi1hmhgb6AbhgAmoaDhorjg2HBsODYcIACagvMMysMuYNUwapg1TBcAE1B+DLUCeGXwZfhleGXwaAATUMkGQAE1DJBkABNQyQZAATUMkGQAE1CHBsLhmnBsODYcNAAJqLMGqYSs5g1TBqmDVMC4AJqPwyvDZWDfwyvDL4MvwygATUuBRgKOVZ8DfgUcCjAUcCjAAcDRgaMBisLgaMDRgaMDRgaMCAA4BFgRYEZiAIsCLAiwIwGMAiwQAHQDcmDaGBvoGUACcGw4EVmcGw4NhwaAAZg1TBqrBRMGqYNUwagAfDL4Mvxa14ZfBl+GV4ZfAA8CjgUYGysHwFHAo4G/Ao4wAcDRgaMDRhDA0YGjA0YGjA0YEABNQyQZAATUMkGQAE1DJBkABNQyQZAATUMvwyvDLGA/hleGXwZfkACago4FHA34PWCjAUcCjAUcFABNQ0YGjA0YGgHYGjA0YGjA0YGAATUCMBjAIsCLBKwmARYEWBFgRgMAAmoNmgKVYG4YG4AJqDQcGw4L1jODYcGw4AJqBeYNUwai4Z5g1TBqmKACaho8Mvgy/BesMvgy/DK8EABNQIwFHAowFHVdwN+BRwKMBgAE1DGBowNGBowM9YmBowNGBowNAAJqD2BFgRgMYBFiVg+AxgEWBFgRYAJqDZoBuYDXDA3AJAAABAwABAAAA8AAAAAEBAwABAAAAQAAAAAIBAwABAAAAAQAAAAMBAwABAAAAAwAAAAYBAwABAAAAAQAAABEBBAABAAAACAAAABYBAwABAAAAQAAAABcBBAABAAAAeAMAABwBAwABAAAAAQAAAAAAAAA=",
      "base64",
    ),
  },
  "g3-2d": {
    width: 240,
    height: 64,
    tiff: Buffer.from(
      "SUkqAFwDAAAAGahkgyAAsAGahkgyAAsAHWH4FGAo4FGAo4FHA34FHGACDJYQ0YJD4JFwSeCVgMOiGjIAMv2BFgRgMYBFgRYEWBGAxgEWCAAgxkMDghgbnQMoAGai1hg4NhwbDg2HBsABQwycyDVMSHmJ5hyDVMAGahwYZXhl8GX4ZXhl8GX5AAoYIhs4SCcJE4S8IKOcgo6ADNQXrD4GjA0YGjA0YGjA0YGjAwAChhk8IEWJCWJHgl4J7IEW4QUAGahorBgMDfQDcMGwAFDDKOJBQcSRweADNQyQZAAWADNQyQZAAWADNQewesTAYwCLAiwIwGMAiwIsCLABRDIgDchgcEMDcAGag0BAyzg2HBsODYcAFIF5kqyJMSDzEuZBqmQapwAZqD8GisFHhl8GX4ZXhl8GgAFCChkJwkLgkuErAYYQUAGahMDRjLhowNGBowNGBowNGBowAFSBGwgRBLEi4JPBNZAiww0gRtgAzUMsMWsM0MDfQDcMAFIaDhhmOJBDkGw5BsPABmoLzDMrDLmDVMGqYNUwXABQjwZYZE8SE4TeQyvCPBoABmoZIMgALABmoZIMgALABmoQ4NhcM04NhwbDhoABQjMGozCBk5iRZkGqYRmBcAGaj8Mrw2Vg38Mrwy+DL8MoAFQRBRhBRxVZPhJcJ+IKMQRBRgAPA0YGjAYrC4GjA0YGjA0YGjAgAKECIEWJD4cQJHYl2JVgweECgA9ANyYNoYG+gZQAInBsJwIDJnEx5ODQADmDVMGqsFEwapg1TBqABIhl8Qy/DDK8SXEMv6IZfAA+BRwKMDZWD4CjgUcDfgUcYAJENGENGCQ+BkYGg4Gg4GgOiGjIAM1DJBkABYAM1DJBkABYAM1DL8MrwyxgP4ZXhl8GX5AApBRxBRwkE4h6xLwgo5yCjoAM1DRgaMDRgaAdgaMDRgaMDRgYABQgiDGECLEhLIJWJeCeyBFuEFABmoNmgKVYG4YG4AKQaDkGw4YZGcg2HINhwAZqBeYNUwai4Z5g1TBqmKACkNHkMvhIY8gvWJ+BhkMr4AM1AjAUcCjAUdV3A34FHAowGAAUECIaMEgmCQmCGGJ8IaMcECgAzUHsCLAjAYwCLErB8BjAIsCLAiwAUSDfQRINzAkG4YiQbmoKAAABAwABAAAA8AAAAAEBAwABAAAAQAAAAAIBAwABAAAAAQAAAAMBAwABAAAAAwAAAAYBAwABAAAAAQAAABEBBAABAAAACAAAABYBAwABAAAAQAAAABcBBAABAAAAVAMAABwBAwABAAAAAQAAACQBBAABAAAAAQAAAAAAAAA=",
      "base64",
    ),
  },
  "g3-2d-lsb": {
    width: 240,
    height: 64,
    tiff: Buffer.from(
      "SUkqAHQDAAAAgFlhEkwAgAaAWWESTACABoBr+IFiQHGgGFAcKA7sB4pjAIBg0hAWg4QPEh0kD1IDhouwmACA6TcQDcSAMUA0EA1EAzFgDBANAoBgTBg4CAM7F5gCgFnRGgYHGw42HGw42ACAwjA5E6wyEp6RZzjBKgOAWeFgmHqYPph+mHqYPph+AoDCIMLmkCCHRA7pISjOCYoLgFlBr+EDi4HFwGJgMbAYWAwsBgYAgMIweQhEIyGNxIP0IG8C0Q5BAYBZYVGDAQP7Auww2ACAwjDFkaDgSOLgAYBZYRJMAIAGgFlhEkwAgAaAWcEbvEYGjAGigWggBowBooFoIBoAgCJMBLATBg7CwA6AWcECAtMcbDjYcLDhAIAS6JlUE8lI8Ix0JlhlglUOgFnBDxY1KB6mD6Yfph6mDxYAgEJQmJBDQgdJh9SAYQgKgFkhA4sxHRYDi4HFwGJgMbAYWAwAgEogNgQiSCPRQfIgawLRMCyB2AaAWWEaRmuYhYF9AXYYAIASFhyGGUeCcIINJ9jwAIBZQc8wU8N0BqsMVhmsMugAgEI8mIaJPBJyyJ4w9RAPFgCAWWESTACABoBZYRJMAIAGgFkhHGzoMMvBhoMNhwUAgELMYMUMgckZiWaCVYaYgQ6AWfHD1MOmBvvD1MP0wfTDFACACiIohqA4qiYfkg75ERQjiKAYAIAHFgOLAaOGDiwGFgOLgcXAYiAAgEIgAtFI+HAEEjfSjVSDwUOgAIAXYCeDLQzsC0wBgMjBhhwImMyR8eRgAYAzWGWwqkGRwSqDVQYrAIBEmD7C9MMw9Ug6wvQXYfoAgA8UB4qBTQ0+oDhQHNgPFMcAgERYDGExSPjAxMCCAwsOLOAiLCYAgFlhEkwAgAaAWWESTACABoBZYfph6mEaA/4w9TB9MP0EgBIUR1AcEuQIr5EeguKcoLgAgFlhMbAYWAwswA0sBhYDi4HFwACAQhDBGALRSEgTpEZ6kDeBaIegAIBZwWYBpRrYYWAHgBIsOMGGwzAxJ9hwgg0HgFmBnsEqgxUd5hmsMlhlFACAEhZPmD4kjCfoNfIDw4SpD4BZgRhQHCgGFFfdgf1AcaAYMACAgkCExSBBBgkZhGHkQ1iMg0ABgFnBG4gGYsAYIBqpwQeMAaKBaCAaAIAiwb4gEuwMJNhhRIKdFQALAAABAwABAAAA8AAAAAEBAwABAAAAQAAAAAIBAwABAAAAAQAAAAMBAwABAAAAAwAAAAYBAwABAAAAAQAAAAoBAwABAAAAAgAAABEBBAABAAAACAAAABYBAwABAAAAQAAAABcBBAABAAAAawMAABwBAwABAAAAAQAAACQBBAABAAAABQAAAAAAAAA=",
      "base64",
    ),
  },
  "g3-wide": {
    width: 2700,
    height: 20,
    tiff: Buffer.from(
      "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",
      "base64",
    ),
  },
};
