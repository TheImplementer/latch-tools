// Reads one email file off the page's own thread, so a large attachment doesn't
// freeze the page and a file built to be endless can be stopped.

import type { Email, Kind } from "./email";

export type Reply =
  | { ok: true; kind: Kind; email: Email }
  | { ok: false; code: string; message: string };

self.onmessage = async ({ data: file }: MessageEvent<File>) => {
  self.postMessage(await read(file));
};

async function read(file: File): Promise<Reply> {
  // Loaded here and not at the top on purpose. Imported at the top, email.ts is
  // built into this file, and the readers then import this file to get at it.
  // Safari runs it a second time for them, so there are two EmailErrors and the
  // check below misses every one the readers throw.
  let lib: typeof import("./email");
  try {
    lib = await import("./email");
  } catch {
    return {
      ok: false,
      code: "LOAD_FAILED",
      message: "Part of this tool didn't load. Check your connection, reload the page and try again.",
    };
  }
  try {
    return { ok: true, ...(await lib.openEmail(new Uint8Array(await file.arrayBuffer()))) };
  } catch (e) {
    if (e instanceof lib.EmailError) return { ok: false, code: e.code, message: e.message };
    return {
      ok: false,
      code: "READ_FAILED",
      message: "This file is damaged or built in a way this tool can't read.",
    };
  }
}
