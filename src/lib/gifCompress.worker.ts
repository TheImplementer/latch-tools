// Runs the GIF compressor off the main thread. One worker does one job: the page
// starts it when "Compress" is pressed and terminates it on cancel.

import { compressGif, type CompressOptions, type CompressResult } from "./gifCompress";

export interface CompressRequest {
  bytes: ArrayBuffer;
  options: CompressOptions;
}

export type CompressReply =
  | { type: "progress"; fraction: number }
  | { type: "done"; result: CompressResult }
  | { type: "error" };

const reply = (message: CompressReply, transfer: Transferable[] = []) =>
  (self as unknown as Worker).postMessage(message, transfer);

self.onmessage = (event: MessageEvent<CompressRequest>) => {
  try {
    let last = 0;
    const result = compressGif(new Uint8Array(event.data.bytes), event.data.options, (fraction) => {
      // One message per percent is plenty, and a short GIF finishes in between.
      if (fraction - last < 0.01) return;
      last = fraction;
      reply({ type: "progress", fraction });
    });
    reply({ type: "done", result }, [result.bytes.buffer]);
  } catch (error) {
    console.error(error);
    reply({ type: "error" });
  }
};
