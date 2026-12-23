// The browser's own decoder and encoder, for the converters that need nothing
// more. Reading and writing fail differently here on purpose: a file that won't
// decode is probably damaged, while one that decodes and won't encode is fine
// and the browser ran out of room.

/** The picture was read but couldn't be written in the new format. */
export class EncodeError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, { cause });
    this.name = "EncodeError";
  }
}

function blank(width: number, height: number) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new EncodeError("No canvas context");
  return { canvas, ctx };
}

/**
 * Draw an image file at its own size. Pass `background` for formats without
 * transparency, or clear areas come out black.
 */
export async function drawFile(
  file: Blob,
  background?: string,
): Promise<HTMLCanvasElement> {
  const bitmap = await createImageBitmap(file);
  try {
    const { canvas, ctx } = blank(bitmap.width, bitmap.height);
    if (background) {
      ctx.fillStyle = background;
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
    ctx.drawImage(bitmap, 0, 0);
    return canvas;
  } finally {
    bitmap.close();
  }
}

/** The same, from pixels a WASM decoder produced. */
export function drawPixels(
  pixels: ImageData,
  background?: string,
): HTMLCanvasElement {
  const { canvas, ctx } = blank(pixels.width, pixels.height);
  ctx.putImageData(pixels, 0, 0);
  if (background) {
    // putImageData replaces what's there, so the colour goes behind it after.
    ctx.globalCompositeOperation = "destination-over";
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }
  return canvas;
}

/** What a WASM encoder takes. */
export function readPixels(canvas: HTMLCanvasElement): ImageData {
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new EncodeError("No canvas context");
  return ctx.getImageData(0, 0, canvas.width, canvas.height);
}

/**
 * Encode as JPG or PNG. `quality` is 0–100, as on the slider. Not for WebP:
 * Safari can't write it, so use canvasToWebp() in webpEncode.ts.
 */
export function encodeCanvas(
  canvas: HTMLCanvasElement,
  type: "image/jpeg" | "image/png",
  quality?: number,
): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) =>
        blob?.type === type
          ? resolve(blob)
          : reject(new EncodeError(`The canvas gave no ${type}`)),
      type,
      quality === undefined ? undefined : quality / 100,
    );
  });
}
