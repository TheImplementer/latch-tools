// Converts one RAR archive off the page's own thread. The page cancels a job by
// terminating the worker, which also frees UnRAR's memory.

import wasmUrl from "node-unrar-js/esm/js/unrar.wasm?url";
import { RarError, type Part } from "./rar";
import { rarToZip, TooBigError, type Converted } from "./rarToZip";

export interface Request {
  files: File[];
  password: string;
}
export type Reply =
  | { type: "progress"; share: number }
  | { type: "done"; result: Converted }
  | { type: "password"; wrong: boolean }
  | { type: "failed"; code: string; message: string };

/** Exists only in workers, so the page's type library leaves it out. */
declare class FileReaderSync {
  readAsArrayBuffer(blob: Blob): ArrayBuffer;
}

const reply = (r: Reply) => self.postMessage(r);

self.onmessage = async ({ data }: MessageEvent<Request>) => {
  reply(await convert(data));
};

async function convert({ files, password }: Request): Promise<Reply> {
  const odd = await lookalike(files[0]);
  if (odd) return { type: "failed", ...odd };

  let wasm: ArrayBuffer;
  try {
    const res = await fetch(wasmUrl);
    if (!res.ok) throw new Error(String(res.status));
    wasm = await res.arrayBuffer();
  } catch {
    return {
      type: "failed",
      code: "LOAD_FAILED",
      message: "Part of this tool didn't load. Check your connection, reload the page and try again.",
    };
  }

  const reader = new FileReaderSync();
  const parts: Part[] = files.map((f) => ({
    name: f.name,
    size: f.size,
    read: (at, length) => new Uint8Array(reader.readAsArrayBuffer(f.slice(at, at + length))),
  }));
  try {
    const result = await rarToZip(wasm, parts, password, (share) => reply({ type: "progress", share }));
    if (result.files.length || result.folders) return { type: "done", result };
    return {
      type: "failed",
      code: result.left.length ? "ALL_DAMAGED" : "EMPTY",
      message: result.left.length
        ? "Nothing in this archive could be unpacked. It is damaged, or it wasn't fully downloaded. Get a fresh copy if you can."
        : "This archive opened, but there are no files in it.",
    };
  } catch (e) {
    return explain(e, files);
  }
}

const gb = (n: number) => `${(n / 1e9).toFixed(1)} GB`;

function explain(e: unknown, files: File[]): Reply {
  const failed = (code: string, message: string): Reply => ({ type: "failed", code, message });
  if (e instanceof TooBigError)
    return e.limit === "bytes"
      ? failed("TOO_BIG", `The files in this archive add up to more than ${gb(e.value).replace(/\.0 /, " ")} once unpacked. This tool stops at 4 GB.`)
      : failed("TOO_MANY_FILES", `This archive holds ${e.value.toLocaleString("en")} files, and this tool stops at 65,000.`);
  if (e instanceof RarError) {
    switch (e.reason) {
      case "NEEDS_PASSWORD":
        return { type: "password", wrong: false };
      case "WRONG_PASSWORD":
        return { type: "password", wrong: true };
      case "MISSING_PART":
        return failed(
          "MISSING_PART",
          e.detail === "1"
            ? "This is a later part of an archive that was split up, and the first part is missing. Choose all the parts together."
            : `This archive was split into parts, and “${e.detail}” is missing. Choose all the parts together, with their original names.`,
        );
      case "UNSUPPORTED":
        return failed("UNSUPPORTED", "This archive was made with a newer kind of RAR than this tool can read. A current version of WinRAR or 7-Zip should open it.");
      case "OUT_OF_MEMORY":
        return failed("OUT_OF_MEMORY", "Unpacking this archive needs more memory than the browser allows. A program such as 7-Zip should manage it.");
      case "NOT_RAR":
        return failed(
          "NOT_RAR",
          /\.exe$/i.test(files[0].name)
            ? "There is no RAR archive in this program. Only self-extracting RAR files that end in .exe can be converted."
            : "This isn't a RAR archive, or its first part is damaged.",
        );
      default:
        return failed("DAMAGED", "This archive is damaged, or it wasn't fully downloaded. Get a fresh copy if you can.");
    }
  }
  const name = e instanceof Error ? e.name : "";
  if (name === "NotReadableError" || name === "NotFoundError")
    return failed("FILE_CHANGED", `The browser can't read ${files.length > 1 ? "these files" : "this file"} any more. It may have been moved or changed. Choose it again.`);
  if (name === "RangeError" || name === "QuotaExceededError")
    return failed("OUT_OF_MEMORY", "The browser ran out of memory. Close other tabs, or try this archive on a computer with more memory.");
  return failed("CONVERT_FAILED", "Something went wrong while converting this archive. Reload the page and try again.");
}

/** Files that often carry a .rar name, or get dropped here by mistake. */
async function lookalike(file: File): Promise<{ code: string; message: string } | undefined> {
  if (!file.size) return { code: "EMPTY_FILE", message: "This file is empty. It may not have finished downloading." };
  let b: Uint8Array;
  try {
    b = new Uint8Array(await file.slice(0, 512).arrayBuffer());
  } catch {
    return { code: "FILE_CHANGED", message: "The browser can't read this file any more. It may have been moved or changed. Choose it again." };
  }
  const starts = (...bytes: number[]) => bytes.every((x, i) => b[i] === x);
  if (starts(0x50, 0x4b, 3, 4) || starts(0x50, 0x4b, 5, 6))
    return { code: "ALREADY_ZIP", message: "This is already a ZIP file, whatever its name says. Change the end of its name to .zip and it should open." };
  if (starts(0x37, 0x7a, 0xbc, 0xaf)) return { code: "SEVEN_ZIP", message: "This is a 7z archive, not a RAR. This tool only reads RAR." };
  if (starts(0x1f, 0x8b)) return { code: "GZIP", message: "This is a gzip file, not a RAR. This tool only reads RAR." };
  if (starts(0x52, 0x45, 0x7e, 0x5e))
    return { code: "RAR_TOO_OLD", message: "This archive was made with RAR 1.4 or older, from the early 1990s. This tool can't read it." };
  if (/^\s*<(?:!doctype|html|head|\?xml)/i.test(new TextDecoder().decode(b)))
    return { code: "WEB_PAGE", message: "This is a web page, not an archive. The download probably failed and saved an error page instead. Try downloading it again." };
}
