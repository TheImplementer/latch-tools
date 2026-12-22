// -----------------------------------------------------------------------
// Change how fast a GIF plays by rewriting its frame delays and nothing else.
//
// The picture data is never decoded, so it comes out byte for byte the same.
// A delay is two bytes in the graphic control extension before each frame.
// Frames without that extension get one inserted, which is the only way the
// file can change size.
//
// Speed has a ceiling. Browsers play a delay of 0 or 1 as 10 hundredths, so 2
// (50 frames a second) is the shortest that works. Going past that means
// dropping frames, and a frame is often a patch on the one before, so dropping
// one means redrawing and re-encoding its neighbours, sometimes with fewer
// colours. This stops at the ceiling instead and reports where it is.
//
// All lengths here are in hundredths of a second ("cs"), the unit GIF uses.
// -----------------------------------------------------------------------

import { durationMs, type Gif, playbackMs } from "./gif";

export { GifError, parseGif, type Gif } from "./gif";

/** Shortest delay browsers honour. */
export const MIN_DELAY = 2;
/** The field is a uint16. */
export const MAX_DELAY = 65535;
/** Slowest speed on offer. Below this a GIF is a slideshow. */
export const MIN_SPEED = 0.1;

export interface Limits {
  /** Length of one pass now, as browsers play it. */
  current: number;
  shortest: number;
  longest: number;
  /** current / shortest: the fastest this GIF can go. */
  maxSpeed: number;
}

export function speedLimits(gif: Gif): Limits {
  const n = gif.frames.length;
  const current = durationMs(gif) / 10;
  const shortest = n * MIN_DELAY;
  const longest = Math.max(
    current,
    Math.min(n * MAX_DELAY, Math.round(current / MIN_SPEED)),
  );
  return { current, shortest, longest, maxSpeed: current / shortest };
}

export interface SpeedPlan {
  /** New delay for each frame. */
  delays: number[];
  /** Sum of `delays`. */
  total: number;
  /** The speed that total really is, relative to how the GIF plays now. */
  speed: number;
  /**
   * Share of the new length (0 to 1) that had to be taken from longer frames
   * because short ones were already at the minimum. Near zero for a GIF with
   * even timing; large when it has a long pause, which then shrinks more than
   * the motion does.
   */
  shifted: number;
}

/**
 * Delays that make one pass last `target` hundredths, or as near as the limits
 * allow, keeping each frame's share of the time wherever that is possible.
 */
export function planDelays(gif: Gif, target: number): SpeedPlan {
  const { current, shortest, longest } = speedLimits(gif);
  // Scale what browsers play, not what is stored: a stored 0 plays as 10.
  const played = gif.frames.map((f) => playbackMs(f.delay) / 10);
  const total = Math.min(longest, Math.max(shortest, Math.round(target)));
  const clamp = (d: number) => Math.min(MAX_DELAY, Math.max(MIN_DELAY, d));

  // Frames pinned at a limit leave the others to make up the difference, so
  // look for the scale at which the clamped delays add up to the target.
  let scale = total / current;
  const sumAt = (s: number) => played.reduce((sum, d) => sum + clamp(d * s), 0);
  if (Math.abs(sumAt(scale) - total) > 1e-6) {
    let lo = 0;
    let hi = MAX_DELAY;
    for (let i = 0; i < 100; i++) {
      scale = (lo + hi) / 2;
      if (sumAt(scale) < total) lo = scale;
      else hi = scale;
    }
  }

  // Whole hundredths only. Carrying the rounding error forward keeps every
  // frame within half a hundredth of its true start, so nothing drifts.
  let carry = 0;
  let short = 0;
  const delays = played.map((d) => {
    const exact = clamp(d * scale);
    const whole = clamp(Math.round(exact + carry));
    carry += exact - whole;
    short += Math.max(0, MIN_DELAY - (d * total) / current);
    return whole;
  });
  const sum = delays.reduce((a, b) => a + b, 0);
  return { delays, total: sum, speed: current / sum, shifted: short / sum };
}

/** A copy of the file with the given delays. Every other byte is kept. */
export function writeDelays(
  bytes: Uint8Array,
  gif: Gif,
  delays: number[],
): Uint8Array<ArrayBuffer> {
  const missing = gif.frames.filter((f) => f.gceOffset === null).length;
  const out = new Uint8Array(bytes.length + missing * 8);
  let from = 0;
  let to = 0;
  const copyUpTo = (end: number) => {
    out.set(bytes.subarray(from, end), to);
    to += end - from;
    from = end;
  };

  gif.frames.forEach((frame, i) => {
    const lo = delays[i] & 255;
    const hi = delays[i] >> 8;
    if (frame.gceOffset === null) {
      copyUpTo(frame.descriptorOffset);
      // No disposal, no transparency: what a frame without one already means.
      out.set([0x21, 0xf9, 4, 0, lo, hi, 0, 0], to);
      to += 8;
    } else {
      copyUpTo(frame.gceOffset + 4);
      out[to++] = lo;
      out[to++] = hi;
      from += 2;
    }
  });
  copyUpTo(bytes.length);

  // Control extensions arrived with GIF89a, so a GIF87a file has to say so.
  if (missing) out[4] = 0x39;
  return out;
}

/** 1.5 → "1.5", 3.333 → "3.33", 12 → "12". */
export const trimNumber = (n: number, places = 2) =>
  String(Number(n.toFixed(places)));

/** "cat.gif" at 2x → "cat-2x.gif". */
export function outputName(name: string, speed: number): string {
  const stem = name.replace(/\.gif$/i, "") || "animation";
  return `${stem}-${trimNumber(speed)}x.gif`;
}

/** What a file that isn't a GIF looks like, when it is easy to tell. */
export function sniffOther(b: Uint8Array): string | null {
  const ascii = (from: number, to: number) =>
    String.fromCharCode(...b.subarray(from, to));
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "a WebP image";
  if (ascii(1, 4) === "PNG") return "a PNG image";
  if (b[0] === 0xff && b[1] === 0xd8) return "a JPEG image";
  if (ascii(4, 8) === "ftyp") return "a video or phone photo";
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf) return "a WebM video";
  return null;
}
