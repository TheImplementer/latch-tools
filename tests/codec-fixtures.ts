// AVIF and JPEG XL for the tests, made and read in Node. sharp can't open JPEG
// XL or write 10-bit AVIF, so this uses the WASM codecs the site itself ships,
// loaded straight from node_modules instead of over the network.

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { expect } from "@playwright/test";
import sharp, { type Sharp } from "sharp";
import { twoTone } from "./converter-suite";

export interface Pixels {
  /** RGBA, 8 bits each. */
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

// The decoder answers with one of these, and Node has none.
(globalThis as { ImageData?: unknown }).ImageData ??= class {
  constructor(
    public data: Uint8ClampedArray,
    public width: number,
    public height: number,
  ) {}
};

/** Without this the codecs look for their .wasm with fetch(), as in a browser. */
async function start(codec: { init: unknown }, wasm: string) {
  const path = `../node_modules/@jsquash/${wasm}`;
  const bytes = await readFile(fileURLToPath(new URL(path, import.meta.url)));
  const init = codec.init as (module: WebAssembly.Module) => Promise<unknown>;
  await init(await WebAssembly.compile(bytes));
}

let jxlEncoder: Promise<typeof import("@jsquash/jxl/encode.js")> | undefined;
let jxlDecoder: Promise<typeof import("@jsquash/jxl/decode.js")> | undefined;
let avifEncoder: Promise<typeof import("@jsquash/avif/encode.js")> | undefined;

export async function rawPixels(image: Sharp): Promise<Pixels> {
  const { data, info } = await image
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return {
    data: new Uint8ClampedArray(data),
    width: info.width,
    height: info.height,
  };
}

/** Lossless, so a test can compare pixels. */
export async function makeJxl(image: Sharp): Promise<Buffer> {
  const codec = await (jxlEncoder ??= (async () => {
    const c = await import("@jsquash/jxl/encode.js");
    await start(c, "jxl/codec/enc/jxl_enc.wasm");
    return c;
  })());
  const pixels = (await rawPixels(image)) as ImageData;
  return Buffer.from(await codec.default(pixels, { lossless: true }));
}

/** Real JPEG XL, by its signature, turned into a PNG that sharp can open. */
export async function jxlToPng(jxl: Buffer): Promise<Buffer> {
  // A bare codestream, or the box that starts a container file.
  expect(jxl.toString("hex", 0, 12)).toMatch(
    /^(ff0a|0000000c4a584c200d0a870a$)/,
  );
  const codec = await (jxlDecoder ??= (async () => {
    const c = await import("@jsquash/jxl/decode.js");
    await start(c, "jxl/codec/dec/jxl_dec.wasm");
    return c;
  })());
  const { data, width, height } = await codec.default(
    new Uint8Array(jxl).buffer,
  );
  return sharp(Buffer.from(data), { raw: { width, height, channels: 4 } })
    .png()
    .toBuffer();
}

/** One flat colour at 10 bits a channel, opaque. */
export async function tenBitAvif(
  width: number,
  height: number,
  [r, g, b]: [number, number, number],
): Promise<Buffer> {
  const codec = await (avifEncoder ??= (async () => {
    const c = await import("@jsquash/avif/encode.js");
    await start(c, "avif/codec/enc/avif_enc.wasm");
    return c;
  })());
  const data = new Uint16Array(width * height * 4);
  for (let i = 0; i < data.length; i += 4) data.set([r, g, b, 1023], i);
  const bytes = await codec.default(
    { data, width, height },
    { bitDepth: 10, quality: 90 },
  );
  return Buffer.from(bytes);
}

/** 96 × 64: left half clear, right half red. */
export const cutOut = () =>
  sharp({
    create: {
      width: 96,
      height: 64,
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    },
  }).composite([
    {
      input: {
        create: { width: 48, height: 64, channels: 3, background: "#c82828" },
      },
      left: 48,
      top: 0,
    },
  ]);

/** twoTone() with a ripple over it, so that a lower quality makes a smaller file. */
export const detailed = () => {
  const ripple = Buffer.alloc(96 * 64 * 4);
  for (let i = 0; i < 96 * 64; i++) {
    ripple.fill(((i * 7919) % 97) + 60, i * 4, i * 4 + 3);
    ripple[i * 4 + 3] = 40;
  }
  const half = { width: 48, height: 64, channels: 3 as const };
  return twoTone().composite([
    { input: { create: { ...half, background: "#c82828" } }, left: 0, top: 0 },
    { input: ripple, raw: { width: 96, height: 64, channels: 4 } },
  ]);
};

/** RGBA in the middle of each half. */
export async function halves(image: Buffer): Promise<[number[], number[]]> {
  const { data, width } = await rawPixels(sharp(image));
  const at = (x: number) => {
    const i = (32 * width + x) * 4;
    return [...data.slice(i, i + 4)];
  };
  return [at(width / 4), at((width * 3) / 4)];
}
