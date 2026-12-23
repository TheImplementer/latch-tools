// WebP from a canvas, in every browser.
//
// Chrome and Firefox encode WebP natively through canvas.toBlob. Safari does
// not: asked for 'image/webp' it quietly returns a PNG, which would be saved
// under a .webp name. So the native result is only trusted when its bytes are
// really WebP, and otherwise the image is encoded with the @jsquash/webp WASM
// encoder, fetched on that first use only. Everything stays on the device.

import { EncodeError, readPixels } from './canvasConvert';
import { loadPart } from './loadPart';

const RIFF = [0x52, 0x49, 0x46, 0x46]; // "RIFF"
const WEBP = [0x57, 0x45, 0x42, 0x50]; // "WEBP"

/** True when the bytes start with a RIFF header whose form type is WEBP. */
export function isWebp(bytes: Uint8Array): boolean {
  if (bytes.length < 12) return false;
  return (
    RIFF.every((b, i) => bytes[i] === b) &&
    WEBP.every((b, i) => bytes[8 + i] === b)
  );
}

async function blobIsWebp(blob: Blob): Promise<boolean> {
  return isWebp(new Uint8Array(await blob.slice(0, 12).arrayBuffer()));
}

/**
 * Encode a canvas as WebP. `quality` is 0–1, as for canvas.toBlob.
 * Rejects with an EncodeError if no encoder produced real WebP bytes; never
 * returns another format.
 */
export async function canvasToWebp(
  canvas: HTMLCanvasElement,
  quality: number,
): Promise<Blob> {
  const native = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, 'image/webp', quality),
  );
  if (native && (await blobIsWebp(native))) return native;

  // init() fetches the WASM here, so a lost download isn't taken for a bad image.
  const encode = await loadPart(async () => {
    const codec = await import('@jsquash/webp/encode');
    await codec.init();
    return codec.default;
  });
  try {
    const buffer = await encode(readPixels(canvas), {
      quality: Math.round(Math.min(1, Math.max(0, quality)) * 100),
    });
    const blob = new Blob([buffer], { type: 'image/webp' });
    if (await blobIsWebp(blob)) return blob;
  } catch (e) {
    throw new EncodeError('WebP encoding failed', e);
  }
  throw new EncodeError('WebP encoding failed');
}
