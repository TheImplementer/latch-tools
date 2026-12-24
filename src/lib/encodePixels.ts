// The step the AVIF and JPEG XL encoders share. They are WASM and fail in their
// own ways, such as a WebAssembly.RuntimeError when memory runs out. By then the
// picture has been read, so whatever goes wrong is about writing it, and the
// page mustn't call the file damaged.

import { EncodeError, readPixels } from "./canvasConvert";

/** `quality` is the slider's number, on the encoder's own scale. */
export async function encodePixels(
  canvas: HTMLCanvasElement,
  encode: (
    pixels: ImageData,
    options: { quality: number },
  ) => Promise<ArrayBuffer>,
  quality: number,
  type: "image/avif" | "image/jxl",
): Promise<Blob> {
  try {
    const bytes = await encode(readPixels(canvas), { quality });
    return new Blob([bytes], { type });
  } catch (e) {
    throw new EncodeError(`The encoder gave no ${type}`, e);
  }
}
