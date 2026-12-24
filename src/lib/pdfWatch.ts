// Opening a PDF for a tool that has to know it saw everything.
//
// pdf.js carries on without the downloads it can't get, and the text or picture
// that needed one is simply missing from what it returns. /check-pdf-redaction/
// would take that for a page with nothing hidden on it, and tell someone that a
// leaking file is clear. /flatten-pdf/ and /extract-images-from-pdf/ would save
// it, and /sign-pdf/ would show it to someone about to sign.

import { PartLoadError, loadPart } from "./loadPart";
import { openPdf, type OpenedPdf } from "./pdf";
import type { FromPdfWatch, ToPdfWatch } from "./pdfWatch.worker";

export interface WatchedPdf extends OpenedPdf {
  /** Whether everything pdf.js has asked for so far arrived. */
  isComplete(): boolean;
  /**
   * Throws PartLoadError if anything pdf.js asked for didn't arrive, however
   * long ago: it keeps the broken font or picture and doesn't ask again. The
   * worker reports a loss before it returns the page that suffered from it, so
   * asking after the page has been read is soon enough.
   */
  assertComplete(): void;
}

export interface WatchOptions {
  /**
   * Make sure of the colour profile for print before opening the file, which
   * costs about 100 KB the first time. Without it nothing goes missing, but
   * printing colours can come out a little off with no warning. Leave it on
   * unless what pdf.js draws is only there to be looked at.
   */
  colour?: boolean;
}

export async function openWatchedPdf(
  bytes: Uint8Array,
  password?: string,
  { colour = true }: WatchOptions = {},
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
          worker.postMessage({ colour } satisfies ToPdfWatch);
        }),
    );
    const { doc, close } = await openPdf(bytes, password, worker);
    return {
      doc,
      isComplete: () => !lost,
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
