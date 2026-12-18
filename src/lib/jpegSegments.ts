// The header segments of a JPEG, shared by the PDF metadata cleaner (which cuts
// the metadata ones out of photos placed in a document) and the photo metadata
// reader (which reads them). Pure byte walking: no dependencies.

export interface JpegSegment {
  /** Offset of the 0xFF that starts the marker. */
  at: number;
  /** Offset just past the segment. */
  end: number;
  marker: number;
}

/** Segments that are pure metadata. ICC (in APP2) and Adobe (APP14) are not. */
export function isMetaSegment(bytes: Uint8Array, at: number, marker: number): boolean {
  if (marker === 0xfe) return true; // COM
  if (marker === 0xe0 || marker === 0xee) return false; // JFIF, Adobe transform
  if (marker === 0xe2) {
    // APP2 carries the ICC colour profile, which changes how the image looks.
    // Other APP2 payloads (FlashPix, MPF) are camera extras.
    const sig = String.fromCharCode(...bytes.subarray(at + 4, at + 15));
    return sig !== "ICC_PROFILE";
  }
  return marker >= 0xe1 && marker <= 0xef;
}

/** Walk a JPEG's header segments up to the image data. Null if it's damaged. */
export function jpegSegments(bytes: Uint8Array): JpegSegment[] | null {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  const segs: JpegSegment[] = [];
  let i = 2;
  while (i + 4 <= bytes.length) {
    if (bytes[i] !== 0xff) return null;
    let m = bytes[i + 1];
    // Fill bytes before a marker are legal.
    while (m === 0xff && i + 2 < bytes.length) {
      i++;
      m = bytes[i + 1];
    }
    if (m === 0xda || m === 0xd9) break; // start of scan / end of image
    if ((m >= 0xd0 && m <= 0xd7) || m === 0x01) {
      i += 2;
      continue;
    }
    const len = (bytes[i + 2] << 8) | bytes[i + 3];
    const end = i + 2 + len;
    if (len < 2 || end > bytes.length) return null;
    segs.push({ at: i, end, marker: m });
    i = end;
  }
  return segs;
}
