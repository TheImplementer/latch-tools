import { loadPart } from "./loadPart";

export interface NamedBlob {
  /** Unique within the batch: see uniqueName() in outputNames.ts. */
  name: string;
  blob: Blob;
}

/** Hand a finished file to the browser's downloads. */
export function saveBlob({ name, blob }: NamedBlob): void {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
}

/**
 * Pack files into one ZIP. JSZip is fetched on the first call, so this throws
 * PartLoadError when that download fails, and an ordinary error when the
 * packing itself does. Either way the files passed in are untouched.
 */
export async function zipFiles(
  files: NamedBlob[],
  onProgress?: (percent: number) => void,
): Promise<Blob> {
  const { default: JSZip } = await loadPart(() => import("jszip"));
  const zip = new JSZip();
  for (const f of files) zip.file(f.name, f.blob);
  return zip.generateAsync({ type: "blob" }, (m) =>
    onProgress?.(Math.round(m.percent)),
  );
}
