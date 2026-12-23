// Opening a PDF for a tool that has to know it saw everything.
//
// pdf.js carries on without the downloads it can't get, and the text or picture
// that needed one is simply missing from what it returns. /check-pdf-redaction/
// would take that for a page with nothing hidden on it, and tell someone that a
// leaking file is clear.

import { PartLoadError, loadPart } from "./loadPart";
import { openPdf, type OpenedPdf } from "./pdf";
import type { FromPdfWatch } from "./pdfWatch.worker";

export interface WatchedPdf extends OpenedPdf {
  /**
   * Throws PartLoadError if anything pdf.js asked for didn't arrive, however
   * long ago: it keeps the broken font or picture and doesn't ask again. The
   * worker reports a loss before it returns the page that suffered from it, so
   * asking after the page has been read is soon enough.
   */
  assertComplete(): void;
}

export async function openWatchedPdf(
  bytes: Uint8Array,
  password?: string,
): Promise<WatchedPdf> {
  const worker = new Worker(new URL("./pdfWatch.worker.ts", import.meta.url), {
    type: "module",
  });
  let lost = false;
  const assertComplete = () => {
    if (lost) throw new PartLoadError(new Error("pdf.js went without a download"));
  };
  try {
    // pdf.js starts talking to a worker it is given straight away, so it can't
    // be given this one until the real worker inside is listening.
    await loadPart(
      () =>
        new Promise<void>((resolve, reject) => {
          worker.addEventListener("message", (e: MessageEvent<FromPdfWatch>) => {
            if (e.data?.pdfWatch === "ready") resolve();
            if (e.data?.pdfWatch !== "lost") return;
            lost = true;
            reject(new Error("pdf.js worker didn't load"));
          });
          worker.addEventListener("error", () => {
            reject(new Error("pdf.js worker didn't start"));
          });
        }),
    );
    const { doc, close } = await openPdf(bytes, password, worker);
    return {
      doc,
      assertComplete,
      close: async () => {
        try {
          await close();
        } finally {
          worker.terminate();
        }
      },
    };
  } catch (e) {
    worker.terminate();
    // What pdf.js says about a file it couldn't open means nothing if part of
    // the reader was missing.
    assertComplete();
    throw e;
  }
}
