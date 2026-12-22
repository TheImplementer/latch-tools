// Runs splitFrames() off the main thread, so a long GIF doesn't freeze the
// page. One job per worker: the page cancels by terminating it.

import { canSplitHere, inspectGif, splitFrames, type SplitFrame, type SplitOptions } from "./gifFrames";

export interface SplitRequest {
  bytes: Uint8Array<ArrayBuffer>;
  opts: SplitOptions;
}

export type SplitReply =
  | { type: "frame"; frame: SplitFrame }
  | { type: "done" }
  /** This worker has no canvas to make a JPG with; the page does it instead. */
  | { type: "unsupported" }
  | { type: "failed"; message: string };

const reply = (message: SplitReply) => self.postMessage(message);

self.onmessage = async (e: MessageEvent<SplitRequest>) => {
  const { bytes, opts } = e.data;
  if (!canSplitHere(opts.format)) {
    reply({ type: "unsupported" });
    return;
  }
  try {
    for await (const frame of splitFrames(bytes, inspectGif(bytes).gif, opts)) {
      reply({ type: "frame", frame });
    }
    reply({ type: "done" });
  } catch (err) {
    reply({ type: "failed", message: String(err) });
  }
};
