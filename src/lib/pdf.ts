// -----------------------------------------------------------------------
// pdf.js plumbing — shared by the PDF tools (redact-pdf today, flatten-pdf
// next). Rendering only: nothing here writes a PDF.
//
// Everything pdf.js needs at runtime is served from our own origin. That is
// the same rule src/lib/detect.ts follows for the ONNX runtime, and for the
// same reason: a tool whose whole promise is "your file never leaves your
// device" should not make the browser talk to a CDN to open that file. The
// worker comes through Vite as a content-hashed asset; the cmaps, fonts, ICC
// profile and decoder wasm are copied into public/pdfjs/<version>/ by
// scripts/sync-pdfjs.mjs.
//
// Note the traffic here is strictly *downloads* of static files. The document
// bytes are handed to pdf.js as an ArrayBuffer we already hold — we never give
// it a URL, so its network layer is never used for the user's file.
// -----------------------------------------------------------------------

import type {
  PDFDocumentLoadingTask,
  PDFDocumentProxy,
  PDFPageProxy,
} from "pdfjs-dist/types/src/display/api";
// Self-hosted worker. `?url` makes Vite emit it as a content-hashed asset in
// /_astro/ (which already carries an immutable cache header) and hands back the
// path. The pre-minified build is used because Vite copies `?url` assets
// verbatim rather than minifying them.
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { loadPart } from "./loadPart";
import { ASSETS } from "./pdfAssets";

/** Points per inch in PDF user space. Scale for a DPI is dpi / 72. */
export const PDF_DPI_BASE = 72;

export type PdfDoc = PDFDocumentProxy;
export type PdfPage = PDFPageProxy;

/**
 * An open document plus its teardown.
 *
 * `destroy()` lives on the loading task, not the document proxy, and it is what
 * actually terminates the worker and releases the file bytes it is holding. A
 * tool that opens a second PDF without it leaks a worker and a whole document
 * per file.
 */
export interface OpenedPdf {
  doc: PdfDoc;
  close(): Promise<void>;
}

/** Why opening a PDF failed, in terms the UI can act on. */
export type PdfOpenFailure = "password" | "wrong-password" | "corrupt" | "load";

export class PdfOpenError extends Error {
  constructor(readonly reason: PdfOpenFailure) {
    super(reason);
    this.name = "PdfOpenError";
  }
}

/**
 * Open a PDF from bytes.
 *
 * IMPORTANT: pdf.js transfers the buffer and leaves the caller's view
 * detached, so this copies. A password retry re-reads from the original File
 * in the caller anyway, but the copy makes the function safe to call twice on
 * the same array without a mystifying failure inside the worker port.
 *
 * Throws PartLoadError when it's pdf.js that is missing, and PdfOpenError when
 * it's the file that can't be opened.
 *
 * `port` is a worker already running pdf.js, for pdfWatch.ts. Its caller stops
 * it. Everyone else leaves it out and pdf.js starts its own.
 */
export async function openPdf(
  bytes: Uint8Array,
  password?: string,
  port?: Worker,
): Promise<OpenedPdf> {
  const pdfjs = await loadPart(() => import("pdfjs-dist"));
  pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

  let task: PDFDocumentLoadingTask | undefined;
  // The cast is for pdf.js's typings, which only allow `port` to be null.
  const worker = port && new pdfjs.PDFWorker({ port } as object);
  try {
    const loading = pdfjs.getDocument({
      data: bytes.slice(),
      password,
      worker,
      cMapUrl: ASSETS + "cmaps/",
      cMapPacked: true,
      standardFontDataUrl: ASSETS + "standard_fonts/",
      iccUrl: ASSETS + "iccs/",
      wasmUrl: ASSETS + "wasm/",
      // Note on JavaScript embedded in a PDF: executing it requires pdf.js's
      // separate scripting sandbox (build/pdf.sandbox.mjs), which is the only
      // thing that references quickjs-eval.wasm. We never import it, so that
      // code cannot run and the wasm isn't shipped — see scripts/sync-pdfjs.mjs.
      //
      // We already hold every byte, so range requests and speculative fetches
      // have nothing to do.
      disableAutoFetch: true,
      disableStream: true,
    });
    task = loading;
    const doc = await loading.promise;
    return {
      doc,
      close: async () => {
        await loading.destroy();
        worker?.destroy();
      },
    };
  } catch (e) {
    // A task that failed to resolve still owns a worker.
    void task
      ?.destroy()
      .catch(() => {})
      .then(() => worker?.destroy());
    const reason = classify(e);
    // pdf.js gives no reason when its worker file is what's missing, so start
    // one and see.
    if (reason === "load" && !port) await loadPart(workerStarts);
    throw new PdfOpenError(reason);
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
    worker.onerror = () =>
      settle(() => reject(new Error("pdf.js worker didn't load")));
  });
}

function classify(e: unknown): PdfOpenFailure {
  const name = e && typeof e === "object" && "name" in e ? e.name : "";
  if (name === "PasswordException") {
    // code 1 = none supplied, 2 = the one supplied was wrong. Telling these
    // apart is the difference between "this file needs a password" and "that
    // password was wrong", which is the whole content of the prompt.
    const code = e && typeof e === "object" && "code" in e ? e.code : 1;
    return code === 2 ? "wrong-password" : "password";
  }
  if (name === "InvalidPDFException") return "corrupt";
  return "load";
}

/** A page's size in PDF points, with its /Rotate already applied. */
export function pageSize(page: PdfPage): { ptW: number; ptH: number } {
  const vp = page.getViewport({ scale: 1 });
  return { ptW: vp.width, ptH: vp.height };
}

/** A page has more pixels at the size asked for than a canvas can hold. */
export class PageTooLargeError extends Error {
  constructor() {
    super("The page is too large to draw at this size");
    this.name = "PageTooLargeError";
  }
}

// What desktop browsers allow, side and area. Past it they don't fail: they
// hand back a canvas that stays blank, and the page would come out empty.
const MAX_CANVAS_SIDE = 16384;
const MAX_CANVAS_PIXELS = MAX_CANVAS_SIDE * MAX_CANVAS_SIDE;
/** The least any browser allows (Safari on a phone). */
export const SMALL_CANVAS_PIXELS = 4096 * 4096;

/** The largest scale, up to `wanted`, that keeps a page within `pixels`. */
export function scaleWithin(
  ptW: number,
  ptH: number,
  wanted: number,
  pixels: number,
): number {
  return Math.min(
    wanted,
    (MAX_CANVAS_SIDE - 1) / Math.max(ptW, ptH),
    // A little under, for the rounding up to whole pixels.
    Math.sqrt((pixels * 0.999) / (ptW * ptH)),
  );
}

/**
 * Render one page onto a fresh canvas at `scale` (1 = 72 DPI).
 *
 * Throws PageTooLargeError, before taking the memory, if it can't be done.
 *
 * The caller owns the canvas and is expected to drop it as soon as the pixels
 * have been consumed — at 300 DPI an A4 page is a ~33 MB surface, so holding
 * more than one at a time is how a long document runs a tab out of memory.
 *
 * `annotations` is spelled out rather than left to pdf.js's default because
 * /flatten-pdf/'s entire promise depends on it. With annotations on, a filled
 * form field's widget is painted from its appearance stream, so rasterising
 * genuinely bakes the value into the page; with them off, the rebuilt document
 * would silently come back blank where every field used to be, and look
 * perfectly fine. Note the trap in the other direction too: `ENABLE_FORMS`
 * reads like the *more* correct constant for a form, and is the wrong one —
 * it hands widgets to the HTML annotation layer and omits them from the canvas.
 */
export async function renderPage(
  page: PdfPage,
  scale: number,
  annotations = true,
): Promise<HTMLCanvasElement> {
  const { AnnotationMode } = await loadPart(() => import("pdfjs-dist"));
  const viewport = page.getViewport({ scale });
  const width = Math.max(1, Math.round(viewport.width));
  const height = Math.max(1, Math.round(viewport.height));
  if (
    Math.max(width, height) > MAX_CANVAS_SIDE ||
    width * height > MAX_CANVAS_PIXELS
  )
    throw new PageTooLargeError();
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new PageTooLargeError();
  // A PDF page is transparent where nothing is drawn; a viewer paints white
  // under it. Without this, redacted output would have black "paper".
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  // Phones and full memory have lower limits, which can't be asked about. The
  // white is only there if the canvas is.
  if (
    width * height > SMALL_CANVAS_PIXELS / 2 &&
    ctx.getImageData(width - 1, height - 1, 1, 1).data[3] !== 255
  ) {
    canvas.width = canvas.height = 0;
    throw new PageTooLargeError();
  }
  await page.render({
    canvas,
    canvasContext: ctx,
    viewport,
    annotationMode: annotations
      ? AnnotationMode.ENABLE
      : AnnotationMode.DISABLE,
  }).promise;
  return canvas;
}

/**
 * The scale that fits a page into `maxLongSide` pixels, never upscaling past
 * `maxScale`. Used for the editor stage and the filmstrip thumbnails.
 */
export function fitScale(
  ptW: number,
  ptH: number,
  maxLongSide: number,
  maxScale = 4,
): number {
  return Math.min(maxScale, maxLongSide / Math.max(ptW, ptH));
}
