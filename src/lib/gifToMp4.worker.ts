// Runs the GIF to MP4 conversion off the page's own thread. Cancelling is
// worker.terminate(), so nothing in here needs to watch for it.

import { GifError, durationMs, parseGif, type Gif } from "./gif";
import { Mp4Error, gifToMp4, isSeeThrough, videoSize, type Mp4Options } from "./gifToMp4";

export type ToWorker =
  | { type: "open"; file: File }
  | { type: "convert"; options: Mp4Options };

export interface GifInfo {
  width: number;
  height: number;
  frames: number;
  durationMs: number;
  truncated: boolean;
  videoWidth: number;
  videoHeight: number;
}

export type FromWorker =
  | { type: "info"; info: GifInfo }
  | { type: "see-through"; value: boolean }
  | { type: "progress"; done: number }
  | { type: "done"; mp4: ArrayBuffer; width: number; height: number; durationMs: number }
  | { type: "error"; code: string };

const post = (message: FromWorker, transfer: Transferable[] = []) =>
  postMessage(message, { transfer });

let bytes: Uint8Array;
let gif: Gif;

self.onmessage = async ({ data }: MessageEvent<ToWorker>) => {
  try {
    if (data.type === "open") {
      bytes = new Uint8Array(await data.file.arrayBuffer());
      gif = parseGif(bytes);
      if (gif.frames.length < 2) return post({ type: "error", code: "STILL" });
      const video = videoSize(gif.width, gif.height);
      post({
        type: "info",
        info: {
          width: gif.width,
          height: gif.height,
          frames: gif.frames.length,
          durationMs: durationMs(gif),
          truncated: gif.truncated,
          videoWidth: video.width,
          videoHeight: video.height,
        },
      });
      post({ type: "see-through", value: isSeeThrough(bytes, gif) });
    } else {
      const { mp4, ...rest } = await gifToMp4(bytes, gif, data.options, (done) =>
        post({ type: "progress", done }),
      );
      post({ type: "done", mp4, ...rest }, [mp4]);
    }
  } catch (e) {
    const code =
      e instanceof GifError || e instanceof Mp4Error
        ? e.code
        : data.type === "open"
          ? "UNREADABLE"
          : "ENCODE_FAILED";
    post({ type: "error", code });
  }
};
