// Page through a finished PDF, drawn from the file that will be downloaded
// rather than from the editor, so what's looked at is what's sent.

import { MAX_STAGE, releaseCanvas } from "./regions";
import { createPageNav } from "./pageNav";
// Not the watched kind: a finished copy is only JPEGs, which pdf.js reads
// without downloading anything more.
import {
  fitScale,
  openPdf,
  pageSize,
  renderPage,
  type OpenedPdf,
} from "./pdf";

export interface CopyPreviewOptions {
  figure: HTMLElement;
  /** The page navigation; see ./pageNav. */
  nav: HTMLElement;
}

export interface CopyPreview {
  /** `first` is page `at` (0-based) as it went into the file. */
  open(file: Blob, first: Blob | null, at: number, total: number, note: string): void;
  /** The page (0-based) being looked at. */
  page(): number;
  /** Let go of the file and its pictures. */
  close(): void;
}

export function createCopyPreview(opts: CopyPreviewOptions): CopyPreview {
  const { figure } = opts;
  let file: Blob | null = null;
  let doc: Promise<OpenedPdf> | null = null;
  let url = "";
  let canvas: HTMLCanvasElement | null = null;
  let at = 0;
  let total = 0;
  // Changes with every page asked for, so a slow one can't land over a later.
  let gen = 0;

  const nav = createPageNav({ root: opts.nav, onGo: (i) => void go(i) });
  const caption = document.createElement("figcaption");

  function put(el: HTMLElement | null, text: string) {
    if (canvas && canvas !== el) releaseCanvas(canvas);
    canvas = el instanceof HTMLCanvasElement ? el : null;
    caption.textContent = text;
    figure.replaceChildren(...(el ? [el] : []), ...(text ? [caption] : []));
    figure.hidden = !el && !text;
  }

  async function go(i: number) {
    const now = ++gen;
    at = i;
    nav.render(at, total);
    const where = `Page ${i + 1} of ${total}`;
    try {
      doc ??= file!.arrayBuffer().then((b) => openPdf(new Uint8Array(b)));
      const opened = await doc;
      if (now !== gen) return;
      const page = await opened.doc.getPage(i + 1);
      const { ptW, ptH } = pageSize(page);
      const drawn = await renderPage(page, fitScale(ptW, ptH, MAX_STAGE));
      page.cleanup();
      if (now !== gen) return releaseCanvas(drawn);
      drawn.setAttribute("role", "img");
      drawn.setAttribute("aria-label", `Page ${i + 1} of your redacted PDF`);
      put(drawn, where);
    } catch (e) {
      if (now !== gen) return;
      console.error("[redact-pdf] could not show the finished page", e);
      put(
        null,
        `We couldn't show page ${i + 1} here. Open the PDF after you download it to look at this page.`,
      );
    }
  }

  function close() {
    gen++;
    const old = doc;
    doc = null;
    file = null;
    void old?.then((d) => d.close()).catch(() => {});
    put(null, "");
    if (url) URL.revokeObjectURL(url);
    url = "";
  }

  return {
    open(f, first, page, count, note) {
      close();
      file = f;
      at = page;
      total = count;
      nav.render(at, total);
      if (!first) return void go(at);
      url = URL.createObjectURL(first);
      const img = document.createElement("img");
      img.src = url;
      img.alt = `Page ${at + 1} of your redacted PDF`;
      img.decoding = "async";
      put(img, note);
    },
    page: () => at,
    close,
  };
}
