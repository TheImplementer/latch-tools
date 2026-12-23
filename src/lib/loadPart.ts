/**
 * Tools download their heavy code on first use, so a dropped connection shows
 * up as a failed import(). Without this wrapper that failure looks the same as
 * a damaged file, and people get told to try a different one.
 */
export class PartLoadError extends Error {
  constructor(cause: unknown) {
    super("A part of the tool could not be downloaded", { cause });
    this.name = "PartLoadError";
  }
}

/** Wrap a dynamic import (or an asset fetch) the tool can't work without. */
export async function loadPart<T>(load: () => Promise<T>): Promise<T> {
  try {
    return await load();
  } catch (e) {
    throw e instanceof PartLoadError ? e : new PartLoadError(e);
  }
}

export const LOAD_FAILED_TITLE = "Part of this tool didn't load";
export const LOAD_FAILED_MESSAGE =
  "Your file is fine. The tool needs to download some code the first time you use it, and that didn't work. Check your connection, reload the page and try again.";
