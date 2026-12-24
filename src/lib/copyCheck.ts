// Read a finished redacted PDF back from the file that will be downloaded, and
// see that it has every page and no text.
//
// It says nothing about whether the right things were covered. Nobody but the
// person who drew the boxes can tell that.

import { loadPart } from "./loadPart";
import { openPdf, type OpenedPdf } from "./pdf";

export type CopyCheck =
  /** Every page is there, and is one picture and nothing else. */
  | { result: "clean" }
  /** A page (1-based) has text in it. */
  | { result: "text"; page: number }
  /** It has this many pages, which is the wrong number. */
  | { result: "pages"; found: number }
  /** Neither. Something couldn't be read, or isn't what it should be. */
  | { result: "unknown" }
  | { result: "skipped" };

export interface CopyCheckOptions {
  /** How many pages it should have. */
  pages: number;
  onProgress?(done: number): void;
  /** Gives up at once, even on a reader that has stopped answering. */
  signal?: AbortSignal;
}

export async function checkCopy(
  file: Blob,
  opts: CopyCheckOptions,
): Promise<CopyCheck> {
  let opened: OpenedPdf | undefined;
  let over = false;
  const read = async (): Promise<CopyCheck> => {
    const bytes = new Uint8Array(await file.arrayBuffer());
    opened = await openPdf(bytes);
    if (over) {
      void opened.close().catch(() => {});
      return { result: "skipped" };
    }
    const { doc } = opened;
    if (doc.numPages !== opts.pages)
      return { result: "pages", found: doc.numPages };
    const made = await howPagesAreMade(bytes).catch((e) => {
      console.error("[redact-pdf] could not look into the copy", e);
      return [];
    });
    let sure = made.length === opts.pages;
    for (let n = 1; n <= doc.numPages && !over; n++) {
      opts.onProgress?.(n - 1);
      try {
        const page = await doc.getPage(n);
        const { items } = await page.getTextContent();
        page.cleanup();
        if (made[n - 1] === "text" || items.some((i) => "str" in i && i.str))
          return { result: "text", page: n };
        if (made[n - 1] !== "picture") sure = false;
      } catch (e) {
        // Text on a later page still has to be found.
        console.error(`[redact-pdf] could not check page ${n}`, e);
        sure = false;
      }
    }
    return { result: sure ? "clean" : "unknown" };
  };

  const stop = new Promise<CopyCheck>((resolve) => {
    const skip = () => resolve({ result: "skipped" });
    if (opts.signal?.aborted) skip();
    opts.signal?.addEventListener("abort", skip, { once: true });
  });
  try {
    return await Promise.race([read(), stop]);
  } catch (e) {
    console.error("[redact-pdf] could not check the copy", e);
    return { result: "unknown" };
  } finally {
    over = true;
    void opened?.close().catch(() => {});
  }
}

/**
 * pdf.js hands back no text for a page it couldn't read properly, too: a font
 * that didn't download, or instructions that didn't unpack. So no text isn't
 * taken as an answer by itself. A second reader looks at how each page is made,
 * and it has to be exactly what ./pdfRaster puts there: a single picture, moved
 * into place. Such a page has no fonts and no words for pdf.js to have missed.
 *
 * Not by asking pdf.js what it would draw, because it decodes the pictures to
 * answer that: 16 seconds for 150 pages in Safari.
 */
async function howPagesAreMade(bytes: Uint8Array): Promise<Made[]> {
  const { PDFDict, PDFDocument, PDFName, PDFRawStream, decodePDFRawStream } =
    await loadPart(() => import("pdf-lib"));
  const name = (s: string) => PDFName.of(s);
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  return doc.getPages().map(({ node }) => {
    let drawn = node.Contents();
    // One stream, or a list of one.
    if (drawn && "size" in drawn && drawn.size() === 1)
      drawn = drawn.lookup(0) as typeof drawn;
    if (!(drawn instanceof PDFRawStream)) return "other";
    const code = new TextDecoder("latin1").decode(
      decodePDFRawStream(drawn).decode(),
    );
    if (WRITES.test(code)) return "text";
    const has = node.Resources();
    const used = has?.lookupMaybe(name("XObject"), PDFDict)?.values() ?? [];
    const picture = used.length === 1 && doc.context.lookup(used[0]);
    return ONE_PICTURE.test(code) &&
      picture instanceof PDFRawStream &&
      picture.dict.get(name("Subtype")) === name("Image") &&
      !has?.lookupMaybe(name("Font"), PDFDict)?.keys().length &&
      // Notes and form fields.
      !node.Annots()?.size()
      ? "picture"
      : "other";
  });
}

type Made = "picture" | "text" | "other";
/** An instruction to write what comes before it: a string, or a list. */
const WRITES = /[)>\]]\s*(?:T[jJ]|['"])(?=\s|$)/;
/** Save, move, draw one picture, restore, and not a thing besides. */
const PLACE = String.raw`(?:\s*(?:q|Q|(?:-?[\d.]+\s+){6}cm)(?=\s|$))*`;
const ONE_PICTURE = new RegExp(
  String.raw`^${PLACE}\s*/\S+\s+Do(?=\s|$)${PLACE}\s*$`,
);
