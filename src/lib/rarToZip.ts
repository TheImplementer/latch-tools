// Turns a RAR archive into a ZIP. The reading is in rar.ts and the writing in
// zipWriter.ts; this decides names, limits and what to say about problems.

import { RarError, RarReader, type Extracted, type Outcome, type Part } from "./rar";
import { crc32, MAX_BYTES, MAX_ENTRIES, ZipWriter } from "./zipWriter";

export interface Converted {
  zip: Blob;
  files: { name: string; size: number }[];
  folders: number;
  /** Files that are in the RAR but not in the ZIP, and why. */
  left: { name: string; why: Exclude<Outcome, "ok"> }[];
  /** The archive ends before it should, so there may have been more. */
  cutShort: boolean;
}

export class TooBigError extends Error {
  constructor(
    readonly limit: "bytes" | "entries",
    readonly value: number,
  ) {
    super(`TOO_BIG ${limit}`);
    this.name = "TooBigError";
  }
}

/** A path that stays inside the folder the ZIP is unpacked to. */
export function safePath(name: string): string {
  return (
    name
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u001f\u007f\\]/g, "_")
      .replace(/^[a-z]:/i, "")
      .split("/")
      .filter((s) => s && s !== "." && s !== "..")
      .join("/") || "unnamed"
  );
}

const PIECE = 8 << 20;

export async function rarToZip(
  wasm: ArrayBuffer,
  parts: Part[],
  password: string,
  onProgress: (share: number) => void,
): Promise<Converted> {
  const reader = await RarReader.create(wasm, parts);
  const listed = reader.list(password);
  if (!password && listed.entries.some((e) => e.encrypted)) throw new RarError("NEEDS_PASSWORD");
  if (listed.entries.length > MAX_ENTRIES) throw new TooBigError("entries", listed.entries.length);
  const total = listed.entries.reduce((n, e) => n + e.size, 0);
  if (total > MAX_BYTES) throw new TooBigError("bytes", total);

  const zip = new ZipWriter();
  const result: Omit<Converted, "zip"> = { files: [], folders: 0, left: [], cutShort: listed.cutShort };
  const taken = new Set<string>();
  const unique = (path: string) => {
    const [, stem, ext] = /^(.*?)(\.[^./]*)?$/s.exec(path)!;
    let name = path;
    for (let n = 2; taken.has(name); n++) name = `${stem} (${n})${ext ?? ""}`;
    taken.add(name);
    return name;
  };

  // Unpacking and compressing each count for half.
  let unpacked = 0;
  let written = 0;
  let last = 0;
  const report = () => {
    const share = total ? Math.min(1, (unpacked + written) / (2 * total)) : 0;
    if (share - last < 0.005) return;
    last = share;
    onProgress(share);
  };

  // Kept only when some files are copies of others, because it holds every
  // file's unpacked data for as long as the job runs.
  const originals = listed.entries.some((e) => e.reference)
    ? new Map<string, { data: Blob; crc: number }>()
    : undefined;

  let pieces: Blob[] = [];
  let loose: Uint8Array<ArrayBuffer>[] = [];
  let looseSize = 0;
  let crc = 0;
  const onBytes = (bytes: Uint8Array) => {
    unpacked += bytes.length;
    // The sizes in the list were checked, but a hostile file can lie in it.
    if (unpacked > MAX_BYTES) throw new TooBigError("bytes", unpacked);
    crc = crc32(crc, bytes);
    loose.push(bytes as Uint8Array<ArrayBuffer>);
    looseSize += bytes.length;
    if (looseSize >= PIECE) {
      pieces.push(new Blob(loose));
      loose = [];
      looseSize = 0;
    }
    report();
  };

  const run = reader.extract(password, onBytes);
  for (;;) {
    const step = run.next();
    if (step.done) {
      result.cutShort ||= step.value.cutShort;
      break;
    }
    const data = new Blob([...pieces, ...loose]);
    const sum = crc;
    pieces = [];
    loose = [];
    looseSize = 0;
    crc = 0;
    await add(step.value, data, sum);
    written += step.value.entry.size;
    report();
  }
  onProgress(1);
  return { ...result, zip: zip.finish() };

  async function add({ entry, outcome, path: own, copyOf }: Extracted, data: Blob, sum: number) {
    const path = safePath(entry.name);
    if (copyOf !== undefined) {
      const original = originals?.get(copyOf);
      if (original) ({ data, crc: sum } = original);
      else outcome = "damaged";
    }
    if (outcome === "ok" && !entry.directory) originals?.set(own, { data, crc: sum });
    if (outcome !== "ok") {
      result.left.push({ name: path, why: outcome });
      return;
    }
    if (entry.directory) {
      if (taken.has(path)) return;
      taken.add(path);
      result.folders++;
    }
    const name = entry.directory ? path : unique(path);
    await zip.add({ name, directory: entry.directory, dosTime: entry.dosTime, mode: entry.mode, crc: sum, data });
    if (!entry.directory) result.files.push({ name, size: data.size });
  }
}
