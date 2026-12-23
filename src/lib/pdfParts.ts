// openPdf, for the tools that need to tell "pdf.js didn't download" from "this
// file can't be read". ./pdf reports both as the reason "load", or lets the raw
// import error through, and either way people were told to try a different PDF.

import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { loadPart } from "./loadPart";
import { openPdf as open, PdfOpenError, type OpenedPdf } from "./pdf";

/** Throws PartLoadError when a part of the reader is missing, else as ./pdf. */
export async function openPdf(bytes: Uint8Array, password?: string): Promise<OpenedPdf> {
  await loadPart(() => import("pdfjs-dist"));
  try {
    return await open(bytes, password);
  } catch (e) {
    // pdf.js gives no reason when its worker file is the part that's missing,
    // so start one and see.
    if (e instanceof PdfOpenError && e.reason === "load") await loadPart(workerStarts);
    throw e;
  }
}

function workerStarts(): Promise<void> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(workerUrl, { type: "module" });
    const settle = (then: () => void) => {
      worker.terminate();
      clearTimeout(timer);
      then();
    };
    // It says hello as soon as it runs. If it does neither, don't blame it.
    const timer = setTimeout(() => settle(resolve), 5000);
    worker.onmessage = () => settle(resolve);
    worker.onerror = () => settle(() => reject(new Error("pdf.js worker didn't load")));
  });
}
