// -----------------------------------------------------------------------
// Animated GIF to MP4 (H.264), using the browser's own encoder through
// WebCodecs. mp4-muxer only writes the container. Runs in a worker.
//
// Several choices here look fussy. Each one answers something a real browser
// did in testing (Chrome 159, Edge 159, Firefox 162, Safari 26.6, on a Mac):
//
//   - isConfigSupported() can't be trusted alone. Firefox and Safari say yes
//     to sizes far beyond the level they were asked for, so a config counts
//     only once it has returned every frame in order. If not, try the next.
//   - A frame's stored duration can't be trusted at the end of a file. See
//     `holds`.
//   - Colours are converted to YUV here, because given RGB each encoder picks
//     its own matrix. Safari is the exception. See `frameFormat`.
// -----------------------------------------------------------------------

import { ArrayBufferTarget, Muxer } from "mp4-muxer";
import { composeFrames, durationMs, playbackMs, type Gif } from "./gif";

export type Mp4ErrorCode = "NO_ENCODER" | "ENCODE_FAILED" | "BAD_SHAPE";

export class Mp4Error extends Error {
  code: Mp4ErrorCode;
  constructor(code: Mp4ErrorCode) {
    super(code);
    this.name = "Mp4Error";
    this.code = code;
  }
}

export type Quality = "small" | "balanced" | "best";
export type Rgb = [number, number, number];

export interface Mp4Options {
  quality: Quality;
  /** How many times the animation plays in the file. */
  repeat: number;
  /** Shown wherever the GIF is transparent, since MP4 has no transparency. */
  background: Rgb;
}

export interface Mp4Result {
  mp4: ArrayBuffer;
  width: number;
  height: number;
  durationMs: number;
}

/** Longest and shortest side every encoder tested would accept. */
export const MAX_SIDE = 4096;
export const MIN_SIDE = 16;

export interface VideoSize {
  /** Each GIF pixel becomes a square this many pixels wide. 1 unless tiny. */
  scale: number;
  width: number;
  height: number;
}

/**
 * H.264 as every player supports it stores colour for 2x2 blocks, so both
 * sides must be even. An odd side gains one pixel, a copy of the edge: nothing
 * is cropped, and nothing is resampled and blurred for the sake of a pixel.
 */
export function videoSize(gifWidth: number, gifHeight: number): VideoSize {
  const scale = Math.ceil(MIN_SIDE / Math.min(gifWidth, gifHeight, MIN_SIDE));
  const even = (n: number) => n + (n & 1);
  const width = even(gifWidth * scale);
  const height = even(gifHeight * scale);
  // 36,864 blocks of 16x16 is the most the highest level here allows.
  const blocks = Math.ceil(width / 16) * Math.ceil(height / 16);
  if (Math.max(width, height) > MAX_SIDE || blocks > 36_864)
    throw new Mp4Error("BAD_SHAPE");
  return { scale, width, height };
}

// H.264 table A-1: level, macroblocks per second, macroblocks per frame, and
// the bit rate in kbit/s that Baseline and Main allow.
const LEVELS: [string, number, number, number][] = [
  ["1e", 40_500, 1_620, 10_000],
  ["1f", 108_000, 3_600, 14_000],
  ["28", 245_760, 8_192, 20_000],
  ["2a", 522_240, 8_704, 50_000],
  ["32", 589_824, 22_080, 135_000],
  ["33", 983_040, 36_864, 240_000],
  ["34", 2_073_600, 36_864, 240_000],
];

/** Codecs to try, best compression first, at the lowest level that fits. */
export function codecsFor(
  size: { width: number; height: number },
  fps: number,
  bitrate: number,
): string[] {
  const w = Math.ceil(size.width / 16);
  const h = Math.ceil(size.height / 16);
  const level = LEVELS.find(
    ([, perSecond, perFrame, kbps]) =>
      w * h <= perFrame &&
      w * h * fps <= perSecond &&
      Math.max(w, h) ** 2 <= 8 * perFrame &&
      bitrate <= kbps * 1000,
  )?.[0];
  if (!level) throw new Mp4Error("BAD_SHAPE");
  // High, Main, Constrained Baseline.
  return [`avc1.6400${level}`, `avc1.4d00${level}`, `avc1.42e0${level}`];
}

// Bits per pixel per frame, and a floor in bit/s. Generous on purpose: the
// encoders treat it as a budget and leave most of it unused on flat artwork,
// while dithered footage needs all of it.
const RATES: Record<Quality, [number, number]> = {
  small: [0.1, 150_000],
  balanced: [0.25, 400_000],
  best: [0.7, 1_000_000],
};

export function bitrateFor(
  size: { width: number; height: number },
  fps: number,
  quality: Quality,
  /** The GIF's own size over its length, in bit/s. */
  gifRate: number,
): number {
  const [perPixel, floor] = RATES[quality];
  // Few frames a second means each differs more from the last, so a slow GIF
  // isn't given less than 10 fps would get.
  let rate = Math.max(size.width * size.height * Math.max(fps, 10) * perPixel, floor);
  // A GIF of a mostly still screen can be tiny for its dimensions, and the rule
  // above then makes an MP4 twice its size. Capping every setting fixed that
  // but smeared the text, so only the one that promises a small file is capped.
  if (quality === "small") rate = Math.min(rate, Math.max(gifRate / 2, 100_000));
  return Math.round(Math.min(rate, 60_000_000));
}

const LONGEST_HOLD_MS = 500;

/**
 * Split one GIF frame's time into the video frames that show it.
 *
 * Timing is kept exact, with a variable frame rate, instead of being forced on
 * to a steady one: GIF delays are whole hundredths, so a steady rate that keeps
 * mixed delays honest would be up to 100 fps. A GIF whose frames all last the
 * same time comes out steady anyway.
 *
 * What does go wrong is the end. Chrome, Edge and Firefox ignore the stored
 * length of the last frame and assume it matches the one before, so a GIF that
 * ends on a two-second pause lost the pause. The last frame is therefore always
 * written as two or more equal parts. Long pauses elsewhere are repeated too,
 * so no player waits seconds for its next frame; repeats cost a few bytes each.
 */
export function holds(ms: number, isLast: boolean): number[] {
  const parts = Math.max(Math.ceil(ms / LONGEST_HOLD_MS), isLast ? 2 : 1);
  return Array<number>(parts).fill(ms / parts);
}

/** What the file says about its colours: sRGB values, BT.709 limited range. */
const COLOUR: VideoColorSpaceInit = {
  primaries: "bt709",
  // Tagging this "bt709", as most tools do, makes Safari brighten mid-greys.
  transfer: "iec61966-2-1",
  matrix: "bt709",
  fullRange: false,
};

/** Flatten on to the background, at the video's size. */
function flatten(
  rgba: Uint8ClampedArray,
  gif: Gif,
  size: VideoSize,
  [red, green, blue]: Rgb,
  out: Uint8Array,
) {
  const { width, height, scale } = size;
  let o = 0;
  for (let y = 0; y < height; y++) {
    const row = Math.min(Math.floor(y / scale), gif.height - 1) * gif.width;
    for (let x = 0; x < width; x++) {
      const p = (row + Math.min(Math.floor(x / scale), gif.width - 1)) * 4;
      const solid = rgba[p + 3] !== 0;
      out[o++] = solid ? rgba[p] : red;
      out[o++] = solid ? rgba[p + 1] : green;
      out[o++] = solid ? rgba[p + 2] : blue;
      out[o++] = 255;
    }
  }
}

/** RGBX to planar 4:2:0, BT.709 limited range, in 16-bit fixed point. */
function toI420(rgb: Uint8Array, width: number, height: number, out: Uint8Array) {
  const stride = width * 4;
  let u = width * height;
  let v = u + u / 4;
  for (let y = 0; y < height; y += 2) {
    for (let x = 0; x < width; x += 2) {
      let r = 0;
      let g = 0;
      let b = 0;
      for (let k = 0; k < 4; k++) {
        const dx = x + (k & 1);
        const dy = y + (k >> 1);
        const p = dy * stride + dx * 4;
        r += rgb[p];
        g += rgb[p + 1];
        b += rgb[p + 2];
        out[dy * width + dx] =
          (11966 * rgb[p] + 40254 * rgb[p + 1] + 4064 * rgb[p + 2] + 1081344) >> 16;
      }
      // r, g and b are sums of four pixels, hence >> 18.
      out[u++] = (-6596 * r - 22189 * g + 28785 * b + 33685504) >> 18;
      out[v++] = (28785 * r - 26145 * g - 2640 * b + 33685504) >> 18;
    }
  }
}

/** Resolves once the encoder is ready for more, so frames don't pile up. */
function roomInQueue(encoder: VideoEncoder): Promise<void> {
  return new Promise((resolve) => {
    const check = () => {
      if (encoder.state !== "configured" || encoder.encodeQueueSize < 4) resolve();
      else {
        // Not every browser fires `dequeue`, so look again shortly regardless.
        const again = () => {
          clearTimeout(timer);
          encoder.removeEventListener("dequeue", again);
          check();
        };
        const timer = setTimeout(again, 20);
        encoder.addEventListener("dequeue", again);
      }
    };
    check();
  });
}

interface Sample {
  key: boolean;
  data: Uint8Array;
  /** Microseconds. */
  at: number;
  length: number;
}

interface Encoded {
  samples: Sample[];
  decoder: VideoDecoderConfig;
}

type FrameFormat = "I420" | "RGBX";
type Failure = "wrong-range" | "failed";

async function encode(
  config: VideoEncoderConfig,
  frameFormat: FrameFormat,
  bytes: Uint8Array,
  gif: Gif,
  size: VideoSize,
  background: Rgb,
  onProgress: (done: number) => void,
): Promise<Encoded | Failure> {
  const { width, height } = size;
  const samples: Sample[] = [];
  const times: { at: number; length: number }[] = [];
  let decoder: VideoDecoderConfig | undefined;
  let failure: Failure | undefined;

  const encoder = new VideoEncoder({
    output(chunk, meta) {
      if (meta?.decoderConfig && !decoder) {
        decoder = meta.decoderConfig;
        // Told the frames were limited range, Safari 26 labels the video full
        // range, which turns black to dark grey. It gets RGB frames right.
        if (frameFormat === "I420" && decoder.colorSpace?.fullRange)
          failure = "wrong-range";
      }
      const due = times[samples.length];
      if (!due || Math.abs(chunk.timestamp - due.at) > 1) {
        // A dropped or reordered frame.
        failure ??= "failed";
        return;
      }
      const data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      samples.push({ key: chunk.type === "key", data, ...due });
    },
    error() {
      failure ??= "failed";
    },
  });

  try {
    encoder.configure(config);
    const rgb = new Uint8Array(width * height * 4);
    const yuv = new Uint8Array(frameFormat === "I420" ? width * height * 1.5 : 0);
    let clock = 0;
    let sinceKey = Infinity;
    for (const { index, rgba, ms } of composeFrames(bytes, gif)) {
      flatten(rgba, gif, size, background, rgb);
      if (frameFormat === "I420") toI420(rgb, width, height, yuv);
      const isLast = index === gif.frames.length - 1;
      const parts = holds(ms, isLast);
      for (let i = 0; i < parts.length; i++) {
        const at = Math.round(clock * 1000);
        clock += parts[i];
        const length = Math.round(clock * 1000) - at;
        times.push({ at, length });
        const frame = new VideoFrame(frameFormat === "I420" ? yuv : rgb, {
          format: frameFormat,
          codedWidth: width,
          codedHeight: height,
          timestamp: at,
          duration: length,
          colorSpace: frameFormat === "I420" ? COLOUR : undefined,
        });
        // A key frame every few seconds keeps scrubbing quick. Never the very
        // last one: repeats put the first key frame right behind it, and H.264
        // doesn't allow two in a row with the same id.
        const keyFrame = sinceKey >= 4000 && !(isLast && i === parts.length - 1);
        encoder.encode(frame, { keyFrame });
        frame.close();
        sinceKey = (keyFrame ? 0 : sinceKey) + parts[i];
        await roomInQueue(encoder);
        if (failure) return failure;
      }
      onProgress((index + 1) / gif.frames.length);
    }
    await encoder.flush();
  } catch {
    return failure ?? "failed";
  } finally {
    if (encoder.state !== "closed") encoder.close();
  }

  if (failure) return failure;
  if (samples.length !== times.length || !samples[0].key || !decoder?.description)
    return "failed";
  return { samples, decoder };
}

function mux({ samples, decoder }: Encoded, size: VideoSize, repeat: number): ArrayBuffer {
  const target = new ArrayBufferTarget();
  const muxer = new Muxer({
    target,
    video: { codec: "avc", width: size.width, height: size.height },
    // The index goes first, so a web page can start playing before the whole
    // file has arrived.
    fastStart: "in-memory",
  });
  const meta = {
    decoderConfig: { ...decoder, colorSpace: COLOUR },
  } as EncodedVideoChunkMetadata;
  const last = samples[samples.length - 1];
  const pass = last.at + last.length;
  // The first frame is a key frame, so a repeat is the same data again.
  for (let n = 0; n < repeat; n++)
    for (const s of samples)
      muxer.addVideoChunkRaw(s.data, s.key ? "key" : "delta", n * pass + s.at, s.length, meta);
  muxer.finalize();
  return target.buffer;
}

export async function gifToMp4(
  bytes: Uint8Array,
  gif: Gif,
  options: Mp4Options,
  onProgress: (done: number) => void = () => {},
): Promise<Mp4Result> {
  if (typeof VideoEncoder === "undefined") throw new Mp4Error("NO_ENCODER");

  const size = videoSize(gif.width, gif.height);
  const total = durationMs(gif);
  const fps = (gif.frames.length * 1000) / total;
  const fastest = 1000 / Math.min(...gif.frames.map((f) => playbackMs(f.delay)));
  const bitrate = bitrateFor(size, fps, options.quality, (bytes.length * 8000) / total);

  let offered = false;
  for (const codec of codecsFor(size, fastest, bitrate)) {
    const config: VideoEncoderConfig = {
      codec,
      width: size.width,
      height: size.height,
      bitrate,
      framerate: fps,
      latencyMode: "quality",
      avc: { format: "avc" },
    };
    const answer = await VideoEncoder.isConfigSupported(config).catch(() => null);
    if (!answer?.supported) continue;
    offered = true;

    const run = (format: FrameFormat) =>
      encode(config, format, bytes, gif, size, options.background, onProgress);
    let made = await run("I420");
    if (made === "wrong-range") made = await run("RGBX");
    if (typeof made === "string") continue;

    return {
      mp4: mux(made, size, options.repeat),
      width: size.width,
      height: size.height,
      durationMs: total * options.repeat,
    };
  }
  throw new Mp4Error(offered ? "ENCODE_FAILED" : "NO_ENCODER");
}

/**
 * Whether any part of the picture is ever see-through, so the page only asks
 * for a background colour when it matters. Most GIFs marked transparent only
 * use it to skip pixels that haven't changed. Gives up after `limitMs` and says
 * yes, which costs nothing worse than an option that has no effect.
 */
export function isSeeThrough(bytes: Uint8Array, gif: Gif, limitMs = 1500): boolean {
  const started = Date.now();
  // Once the first frame is solid, only undoing a frame can open a hole.
  const canOpen = gif.frames.some((f) => f.disposal >= 2);
  for (const { rgba } of composeFrames(bytes, gif)) {
    for (let p = 3; p < rgba.length; p += 4) if (rgba[p] === 0) return true;
    if (!canOpen) return false;
    if (Date.now() - started > limitMs) return true;
  }
  return false;
}
