// -----------------------------------------------------------------------
// PDF redaction — one file in, N pages, one file out.
//
// The safety story is the whole reason this tool exists, and it is a property
// of the pipeline rather than a feature bolted onto it. A black rectangle drawn
// in a PDF editor is an object stacked on top of the text; the text object is
// untouched and comes straight back out with copy-paste. Here every page is
// rendered to a canvas, the bars are composited into those pixels, and the
// output PDF is rebuilt from the rasters — so the text layer does not survive
// to be recovered, because it is never carried across.
//
// Two consequences we own up to in the UI rather than hide: the result is
// images (no selectable or searchable text, and no text for a screen reader),
// and it is usually larger than the original.
//
// Shares the drag-a-box editing layer with the image tools via ./regions. What
// is genuinely different here is the queue: images are N files in and N files
// out, a PDF is one file in and one file out, so this module owns its own
// intake, page model and export rather than pretending a page is a File.
//
// Memory: page canvases are released as soon as they have been encoded, so a
// long document walks through them rather than accumulating them. At 300 DPI an
// A4 page is a ~33 MB surface and a 150-page document would be 5 GB if they were
// all held. See ./pdfRaster, which owns the export loop and that guarantee.
// -----------------------------------------------------------------------

import { createDropzone } from "./dropzone";
import {
  PdfOpenError,
  fitScale,
  pageSize,
  renderPage,
  SMALL_CANVAS_PIXELS,
} from "./pdf";
import { openWatchedPdf, type WatchedPdf } from "./pdfWatch";
import {
  LOAD_FAILED_MESSAGE,
  LOAD_FAILED_TITLE,
  PartLoadError,
  loadPart,
} from "./loadPart";
import { reloadPage } from "./reloadPage";
import {
  DPI_HIGH,
  DPI_STANDARD,
  canvasToBlob,
  dpiWithin,
  rasterisePdf,
} from "./pdfRaster";
import {
  MAX_STAGE,
  ACTION_LABEL,
  THUMB,
  bakeRegions,
  contains,
  copyRegions,
  clamp,
  createRegionEditor,
  isGradual,
  listNumbers,
  plural,
  raf,
  releaseCanvas,
  reveal,
  setFocus,
  type Rect,
} from "./regions";
import { createEditorTools, isTouch, toolOf } from "./editorTools";
import { checkCopy, type CopyCheck } from "./copyCheck";
import { createCopyPreview } from "./copyPreview";
import { uniqueName } from "./outputNames";
import { createPageNav } from "./pageNav";
import { createPageStrip } from "./pageStrip";
import {
  createSearchLog,
  renderReview,
  reviewGroups,
} from "./redactReview";
import { createHistory } from "./regionHistory";
import {
  PATTERN_KINDS,
  findMatches,
  groupKey,
  type FindKind,
  type PatternKind,
} from "./findPatterns";
import { boxesFor, hasInk, inkOf, readPageText, type PageText } from "./pdfFind";

/** One page of the loaded document. Holds no full-resolution pixels. */
interface Page {
  /** 1-based, as pdf.js numbers them. */
  n: number;
  /** Size in PDF points, with /Rotate already applied. */
  ptW: number;
  ptH: number;
  thumbUrl: string;
  regions: Rect[];
}

type Panel =
  | "drop"
  | "password"
  | "editor"
  | "review"
  | "processing"
  | "done"
  | "error";

const MAX_SIZE_MB = 100;
const MAX_SIZE_BYTES = MAX_SIZE_MB * 1024 * 1024;
// Rendering is linear in page count and the output is held in memory before
// download, so this is a real ceiling rather than a guess. Stated up front in
// the drop-zone copy so nobody discovers it after a two-minute wait.
const MAX_PAGES = 150;

/** The most pixels a page may have in the copy. A2 at 300 DPI, or A0 at 150. */
const PAGE_PIXELS = 40_000_000;

/** plural() for words that don't just take an "s" ("box" → "boxes"). */
const pl = (n: number, one: string, many: string) =>
  `${n} ${n === 1 ? one : many}`;

function formatBytes(b: number): string {
  if (b < 1024) return b + " B";
  if (b < 1024 * 1024) return (b / 1024).toFixed(1) + " KB";
  return (b / (1024 * 1024)).toFixed(1) + " MB";
}

export function initPdfRedactWidget(root: HTMLElement): void {
  const q = <T extends HTMLElement = HTMLElement>(sel: string) =>
    root.querySelector(sel) as T;

  // ---- Elements ----
  const panels: Record<Panel, HTMLElement> = {
    drop: q('[data-panel="drop"]'),
    password: q('[data-panel="password"]'),
    editor: q('[data-panel="editor"]'),
    review: q('[data-panel="review"]'),
    processing: q('[data-panel="processing"]'),
    done: q('[data-panel="done"]'),
    error: q('[data-panel="error"]'),
  };
  const dropzone = q('[data-el="dropzone"]');
  const fileInput = q<HTMLInputElement>('[data-el="file-input"]');
  const browseBtn = q('[data-el="browse-btn"]');
  const dzTitle = q('[data-el="dz-title"]');
  /** Only on the pages that offer the example. */
  const exampleBtn = root.querySelector<HTMLButtonElement>(
    '[data-el="example-btn"]',
  );
  const exampleNote = root.querySelector<HTMLElement>(
    '[data-el="example-note"]',
  );
  const stage = q<HTMLCanvasElement>('[data-el="stage"]');
  const qualityInput = q<HTMLSelectElement>('[data-el="quality"]');
  const undoBtn = q<HTMLButtonElement>('[data-el="undo-btn"]');
  const clearBtn = q<HTMLButtonElement>('[data-el="clear-btn"]');
  const applyAllBtn = q<HTMLButtonElement>('[data-el="apply-all-btn"]');
  const applyBtn = q<HTMLButtonElement>('[data-el="apply-btn"]');
  const copyNote = q('[data-el="copy-note"]');
  const editorHint = q('[data-el="editor-hint"]');
  const strip = q('[data-el="filmstrip"]');
  const widgetTitle = q('[data-el="widget-title"]');
  const procTitle = q('[data-el="proc-title"]');
  const procSub = q('[data-el="proc-sub"]');
  const procMeter = q('[data-el="proc-meter"]');
  const procBar = q('[data-el="proc-bar"]');
  const procFill = q('[data-el="proc-fill"]');
  const procCount = q('[data-el="proc-count"]');
  const procPct = q('[data-el="proc-pct"]');
  const cancelRow = root.querySelector<HTMLElement>('[data-el="cancel-row"]');
  const cancelBtn = root.querySelector<HTMLButtonElement>('[data-el="cancel"]');
  const cancelNote = q('[data-el="cancel-note"]');
  const pwForm = q<HTMLFormElement>('[data-el="pw-form"]');
  const pwInput = q<HTMLInputElement>('[data-el="pw-input"]');
  const pwMessage = q('[data-el="pw-message"]');
  const pwCancelBtn = q<HTMLButtonElement>('[data-el="pw-cancel"]');
  const costNote = q('[data-el="cost-note"]');
  const reviewTitle = q('[data-el="review-title"]');
  const reviewSearch = q('[data-el="review-search"]');
  const reviewList = q('[data-el="review-groups"]');
  const reviewCost = q('[data-el="review-cost"]');
  const doneOld = q('[data-el="done-old"]');
  const doneCheck = q('[data-el="done-check"]');
  const checkName = q('[data-el="check-name"]');
  const doneTitle = q('[data-el="done-title"]');
  const doneSub = q('[data-el="done-sub"]');
  const doneFile = q('[data-el="done-file"]');
  const doneActions = q('[data-el="done-actions"]');
  const doneStatus = q('[data-el="done-status"]');
  const downloadBtn = q('[data-el="download-btn"]');
  const downloadLabelEl = q('[data-el="download-label"]');
  const anotherBtn = q('[data-el="another-btn"]');
  const errTitle = q('[data-el="err-title"]');
  const errMessage = q('[data-el="err-message"]');
  const errAnother = q('[data-panel="error"] [data-el="try-another-btn"]');
  const reloadBtn = q('[data-el="reload-btn"]');
  // The editor's "Start over" and the error panel's "Try another file" share
  // this data-el; q() would only bind the first, leaving the error button dead.
  const tryAnotherBtns = root.querySelectorAll<HTMLButtonElement>(
    '[data-el="try-another-btn"]',
  );
  const findForm = q<HTMLFormElement>('[data-el="find-form"]');
  const findInput = q<HTMLInputElement>('[data-el="find-input"]');
  const findBtn = q<HTMLButtonElement>('[data-el="find-btn"]');
  const findLabel = q('[data-el="find-label"]');
  const findStatus = q('[data-el="find-status"]');
  const findWarn = q('[data-el="find-warn"]');
  const findList = q('[data-el="find-list"]');
  const findClear = q<HTMLButtonElement>('[data-el="find-clear"]');
  const kindBoxes = Array.from(
    root.querySelectorAll<HTMLInputElement>("[data-find-kind]"),
  );

  const lostNote = q('[data-el="lost"]');
  const lostText = q('[data-el="lost-text"]');
  const loadAgainBtn = q<HTMLButtonElement>('[data-el="load-again"]');

  /** The page's own heading for the widget, to go back to on reset. */
  const restingTitle = widgetTitle.textContent;

  // ---- State ----
  let opened: WatchedPdf | null = null;
  let sourceFile: File | null = null;
  let pages: Page[] = [];
  let active = -1;
  let stageImg: HTMLCanvasElement | null = null;
  let result: { blob: Blob; name: string } | null = null;
  /** Names already handed to the browser for this document, lowercased. */
  let handedOut = new Set<string>();
  /** The original asks for a password. The copy won't. */
  let locked = false;
  // Two canvases this size are alive while a page's boxes are put on it.
  const pagePixels = isTouch() ? SMALL_CANVAS_PIXELS : PAGE_PIXELS;
  /** Kept while the document is open, to open it again; see loadAgain(). */
  let password: string | undefined;
  /** Something this document needs didn't download; see intact(). */
  let lost = false;
  let cancelled = false;
  /** Set while the finished copy is being checked, to skip the rest of that. */
  let checking: AbortController | null = null;
  let busy = false;
  // Find: each page's text is read once per document and kept, so a second
  // search doesn't re-parse every page. `docGen` changes whenever the document
  // goes away, which is how a search still running notices and stops.
  let textCache: (PageText | null)[] = [];
  let foundInfo = new Map<string, { kind: FindKind; text: string }>();
  let finding = false;
  let stopFind = false;
  let lastHit = 0;
  /** What the last search reported, kept so it can be brought up to date. */
  let lastFind: {
    keys: Set<string>;
    /** The sentence to show while its boxes are exactly as it left them. */
    text: string;
    /** foundBoxes() at that moment. */
    was: string;
    /** Follows the count once they aren't. */
    tail: string;
    unreadable: number[];
  } | null = null;
  /** The occurrence each results row last showed. */
  let shownHit = new Map<string, number>();
  /** What this document's searches covered, and pages they couldn't read. */
  const searches = createSearchLog();
  const noText = new Set<number>();
  let docGen = 0;
  // The page on its way to the stage. Until it lands the stage still shows the
  // last one, so nothing may be drawn on it, and edits wait their turn.
  let view: Promise<void> = Promise.resolve();
  let viewGen = 0;
  let viewLoading = false;

  function regions(): Rect[] {
    return active >= 0 && pages[active] ? pages[active].regions : [];
  }
  function totalRegions(): number {
    return pages.reduce((n, p) => n + p.regions.length, 0);
  }
  function markedPages(): number {
    return pages.filter((p) => p.regions.length > 0).length;
  }
  function showPanel(name: Panel, scroll = false) {
    for (const [k, el] of Object.entries(panels)) el.hidden = k !== name;
    setFocus(root, name === "editor", scroll);
    if (name === "editor") tools.view.refresh();
  }
  function dpi(): number {
    return qualityInput.value === "high" ? DPI_HIGH : DPI_STANDARD;
  }

  const editor = createRegionEditor({
    stage,
    getRegions: regions,
    getStageImg: () => (viewLoading ? null : stageImg),
    getEffect: () => "blackout",
    // Blackout ignores strength — the pixels are replaced outright, so there is
    // no "how much" to tune. The control in that slot is output DPI instead.
    getStrength: () => 1,
    getTool: () => toolOf(root),
    onEdit: (kind, action) => {
      if (kind === "commit" && action) {
        const box = regions()[editor.selected()]?.id;
        history.commit(
          ACTION_LABEL[action] + onPage(),
          pages[active],
          isGradual(action) ? `${action} ${box}` : undefined,
        );
        renderStrip();
        renderFindList();
      }
      updateHint(
        kind === "step"
          ? `Box ${editor.selected() + 1} of ${regions().length}${onPage()} selected.`
          : undefined,
      );
      if (kind === "step") tools.showSelected();
    },
  });

  const tools = createEditorTools({
    root,
    stage,
    editor,
    getRegions: regions,
    edit,
    sharpen: () => void sharpen(),
    onTool: () => updateHint(),
    noun: "page",
  });

  // ---- History ----
  const history = createHistory(() => pages);

  /** " on page 2", or nothing in a one-page document. */
  function onPage(): string {
    return pages.length > 1 ? ` on page ${active + 1}` : "";
  }

  /** After any change made outside the editor: store it, then redraw. */
  function changed(label: string, note?: string) {
    history.commit(label, pages[active]);
    refresh(note);
  }

  function refresh(note?: string) {
    editor.setSelected(-1);
    renderStrip();
    renderFindList();
    updateHint(note);
    editor.draw();
  }

  /**
   * Run an edit once the right page is on the stage and no drag is in flight.
   * Changing regions under a drag corrupts the editor's indices.
   */
  async function edit(fn: () => void | Promise<void>) {
    const gen = docGen;
    await view;
    if (gen !== docGen || busy || !pages[active] || !editor.isIdle()) return;
    await fn();
  }

  async function undo() {
    const step = history.undo();
    if (!step) return;
    // Go back to where it happened, unless what's on screen changed with it.
    const at = pages.indexOf(step.view);
    if (at >= 0 && at !== active && !step.before.has(pages[active]))
      await setActive(at);
    refresh(`Undid ${step.label}.`);
  }

  // ---- Copy ----
  /** `alert`: something went wrong, so don't let it pass for a tip. */
  function updateHint(note?: string, alert = false) {
    editorHint.classList.toggle("is-alert", alert);
    const n = regions().length;
    const where = pages.length > 1 ? ` on page ${active + 1}` : "";
    let hint: string;
    if (n === 0) {
      hint =
        toolOf(root) === "move"
          ? `Choose ${isTouch() ? "Draw" : "Draw or Add box"}, then cover anything you want to hide${where}.`
          : pages.length > 1
            ? `Drag a box over anything to hide${where}. Each page keeps its own boxes.`
            : "Drag a box over anything you want to hide. Add as many as you need.";
    } else {
      hint = `${plural(n, "area")}${where} will be blacked out. ${toolOf(root) === "move" ? "Choose Draw to add more, or to change one." : "Drag to add more, or click one to move, resize, or delete it."}`;
    }
    editorHint.textContent = note ?? hint;
    syncControls();
  }

  function syncControls() {
    const n = regions().length;
    tools.sync();
    // Clearing a page or undoing the last step disables the very button that
    // was pressed, which would drop keyboard focus to the top of the document.
    const focused = document.activeElement;
    undoBtn.disabled = !history.canUndo();
    clearBtn.disabled = n === 0;
    if (focused === clearBtn && clearBtn.disabled) undoBtn.focus();
    else if (focused === undoBtn && undoBtn.disabled)
      stage.focus({ preventScroll: true });
    applyAllBtn.disabled = n === 0 || pages.length < 2;
    applyAllBtn.hidden = pages.length < 2;
    copyNote.hidden = applyAllBtn.disabled;
    copyNote.textContent = copyNote.hidden ? "" : describeCopy(n);

    const total = totalRegions();
    applyBtn.disabled = total === 0 || busy || finding || lost;
    findBtn.disabled = lost;
    // A longer document says this in the review instead.
    costNote.hidden = pages.length !== 1;
    costNote.textContent = costNote.hidden ? "" : describeCost();
  }

  /** What is lost by turning pages into pictures. */
  function describeCost(): string {
    return (
      "Every page of the copy is a picture, so its text can't be selected, searched or read by a screen reader. The file may be larger than the original." +
      (locked
        ? " The original needs a password to open, but the copy won't."
        : "") +
      describeLarge()
    );
  }

  /** Which pages are too large for the chosen quality, and what they get. */
  function describeLarge(): string {
    const large = pages
      .map((p) => ({ n: p.n, dpi: dpiWithin(p.ptW, p.ptH, dpi(), pagePixels) }))
      .filter((p) => Math.round(p.dpi) < dpi());
    if (!large.length) return "";
    const least = Math.floor(Math.min(...large.map((p) => p.dpi)));
    const many = large.length > 1;
    const who =
      pages.length === 1
        ? "This page is"
        : `${listPages(large.map((p) => p.n)).replace(/^p/, "P")} ${many ? "are" : "is"}`;
    return ` ${who} very large, so ${many ? "they" : "it"} will be made at ${many ? "as little as " : ""}${least} DPI to fit in your browser's memory.`;
  }

  /** What "Copy boxes to all pages" is about to do. */
  function describeCopy(n: number): string {
    const others = pages.length - 1;
    const what =
      n === 1
        ? "the box on this page"
        : `${n === 2 ? "both" : `all ${n}`} boxes on this page${editor.selected() >= 0 ? ", not just the selected one," : ""}`;
    return `Copies ${what} to the ${others === 1 ? "other page" : `${others} other pages`}. ${mixedPages()}`.trim();
  }

  /**
   * Which pages differ from this one in size or shape. A box is copied to the
   * same relative place, so on those it may not land on the same content.
   */
  function mixedPages(): string {
    const { ptW, ptH } = pages[active];
    const ns = pages
      .filter((p) => Math.abs(p.ptW - ptW) > 1 || Math.abs(p.ptH - ptH) > 1)
      .map((p) => p.n);
    if (!ns.length) return "";
    const who =
      ns.length > 6
        ? `${ns.length} pages are`
        : ns.length === 1
          ? `Page ${ns[0]} is`
          : `Pages ${listNumbers(ns)} are`;
    return `${who} a different size or shape, so check where the boxes land.`;
  }

  function setTitle() {
    widgetTitle.textContent =
      pages.length > 1
        ? `Page ${active + 1} of ${pages.length}`
        : "Draw over what to hide";
  }

  function setProgress(done: number, total: number, label: string) {
    const pct = total ? Math.round((done / total) * 100) : 0;
    procFill.style.width = pct + "%";
    procBar.setAttribute("aria-valuenow", String(pct));
    procCount.textContent = label;
    procPct.textContent = pct + "%";
  }

  // ---- Page strip ----
  const pageStrip = createPageStrip<Page>({
    strip,
    label: (pg, i, total) =>
      `Page ${i + 1} of ${total}${pg.regions.length ? `, ${plural(pg.regions.length, "area")} marked` : ", no areas marked"}`,
    page: (pg) => ({ w: pg.ptW, h: pg.ptH }),
    onPick: (i) => {
      if (i !== active) void setActive(i);
    },
  });
  function renderStrip() {
    pageStrip.render(pages, active);
    pageNav.render(active, pages.length);
  }
  const pageNav = createPageNav({
    root: q('[data-el="page-nav"]'),
    onGo: (i) => void setActive(i),
  });

  // ---- Intake ----
  function isPdf(f: File): boolean {
    return f.type === "application/pdf" || /\.pdf$/i.test(f.name);
  }

  async function acceptFile(file: File, example = false) {
    if (exampleNote) exampleNote.hidden = !example;
    if (!isPdf(file)) {
      showError(
        "That isn't a PDF",
        "Please choose a PDF file. To black out details in a photo or screenshot, use the image redaction tool instead.",
      );
      return;
    }
    if (file.size > MAX_SIZE_BYTES) {
      showError(
        "That PDF is too large",
        `${file.name} is ${formatBytes(file.size)}. This tool handles files up to ${MAX_SIZE_MB} MB, because the whole document has to fit in your browser's memory.`,
      );
      return;
    }
    sourceFile = file;
    await openAndBuild();
  }

  /** Make the example here, then open it like any other file. */
  async function openExample() {
    procTitle.textContent = "Making the example";
    procSub.textContent = "A two-page statement, made in your browser";
    procMeter.hidden = true;
    widgetTitle.textContent = "Opening…";
    showPanel("processing");
    let file: File;
    try {
      const { makeExampleStatement } = await loadPart(
        () => import("./exampleStatement"),
      );
      file = await makeExampleStatement();
    } catch (e) {
      console.error("[redact-pdf] could not make the example", e);
      if (e instanceof PartLoadError)
        showError(
          LOAD_FAILED_TITLE,
          "The example is made by some code that didn't download. Check your connection, reload the page and try again.",
          true,
        );
      else
        showError(
          "We couldn't make the example",
          "Something went wrong in your browser. You can still use a PDF of your own.",
        );
      return;
    }
    await acceptFile(file, true);
  }

  /**
   * Open the stored file and build the page list.
   *
   * `password` is only supplied on a retry from the password panel. Note the
   * bytes are re-read from the File every time: pdf.js transfers the buffer it
   * is given, so the previous attempt's array is detached.
   */
  async function openAndBuild(withPassword?: string) {
    if (!sourceFile) return;
    procTitle.textContent = "Opening your PDF";
    procSub.textContent = "Opening your PDF…";
    procMeter.hidden = true;
    widgetTitle.textContent = "Opening…";
    showPanel("processing");
    await raf();

    await releaseDoc();
    let next: WatchedPdf;
    try {
      const bytes = new Uint8Array(await sourceFile.arrayBuffer());
      next = await openWatchedPdf(bytes, withPassword);
      // Only the export needs this, but fetch it now. Browsers remember a
      // failed import until the page is reloaded, and a reload at that point
      // would cost every box the person had drawn.
      await loadPart(() => import("pdf-lib")).catch(async (e) => {
        await next.close();
        throw e;
      });
    } catch (e) {
      handleOpenFailure(e);
      return;
    }

    if (next.doc.numPages > MAX_PAGES) {
      await next.close();
      showError(
        "That document has too many pages",
        `It has ${next.doc.numPages} pages and this tool handles up to ${MAX_PAGES}. Split it first, then redact the part you need.`,
      );
      return;
    }

    opened = next;
    password = withPassword;
    locked = password !== undefined;
    try {
      await buildPages();
    } catch (e) {
      if (e instanceof PartLoadError) {
        showError(LOAD_FAILED_TITLE, LOAD_FAILED_MESSAGE, true);
        return;
      }
      showError(
        "We couldn't read that PDF",
        "The file opened but its pages could not be rendered. It may be damaged.",
      );
      return;
    }
    history.reset();
    await setActive(0);
    showPanel("editor", true);
    void fillStrip();
  }

  function handleOpenFailure(e: unknown) {
    if (e instanceof PartLoadError) {
      showError(LOAD_FAILED_TITLE, LOAD_FAILED_MESSAGE, true);
      return;
    }
    const reason = e instanceof PdfOpenError ? e.reason : "load";
    if (reason === "password" || reason === "wrong-password") {
      // Deliberately NOT showError(): needing a password is an ordinary state
      // of an ordinary file, not a failure, and the error panel's only exit
      // throws the file away.
      pwMessage.textContent =
        reason === "wrong-password"
          ? "That password didn't work. Check it and try again."
          : "This PDF is password-protected. Enter its password to open it. The password stays in your browser, like the file.";
      pwInput.value = "";
      widgetTitle.textContent = "Password needed";
      showPanel("password");
      pwInput.focus();
      return;
    }
    if (reason === "corrupt") {
      showError(
        "We couldn't open that PDF",
        "The file appears to be damaged or isn't really a PDF. Try re-saving or re-exporting it, then open it here again.",
      );
      return;
    }
    showError(
      "We couldn't open that PDF",
      "Something went wrong while reading the file. Try again, or try a different PDF.",
    );
  }

  /** Learn each page's size. Their pictures come later: see fillStrip(). */
  async function buildPages() {
    const doc = opened!.doc;
    const total = doc.numPages;
    pages = [];

    procTitle.textContent = `Reading ${plural(total, "page")}`;
    procSub.textContent = "This doesn't take long.";
    procMeter.hidden = total < 2;
    for (let i = 1; i <= total; i++) {
      if (i % 10 === 1) {
        setProgress(i - 1, total, `${i} of ${total}`);
        await raf();
      }
      const page = await doc.getPage(i);
      pages.push({ n: i, ...pageSize(page), thumbUrl: "", regions: [] });
      page.cleanup();
    }
    setProgress(total, total, "");
  }

  /**
   * Draw the strip's pictures while the person is already working, nearest to
   * the page they're on first. Anything they're waiting for goes before it.
   */
  async function fillStrip() {
    if (pages.length < 2) return;
    const gen = docGen;
    const from = opened!;
    const left = new Set(pages.keys());
    const stale = () => gen !== docGen || from !== opened || lost;
    while (left.size) {
      while (!stale() && (busy || finding || viewLoading || !editor.isIdle()))
        await new Promise((r) => setTimeout(r, 100));
      if (stale()) return;
      let i = -1;
      for (const k of left)
        if (i < 0 || Math.abs(k - active) < Math.abs(i - active)) i = k;
      left.delete(i);
      let thumbUrl: string;
      try {
        ({ thumbUrl } = await makeThumb(from, i + 1));
      } catch {
        if (!stale()) intact();
        return;
      }
      if (stale()) return URL.revokeObjectURL(thumbUrl);
      pages[i].thumbUrl = thumbUrl;
      pageStrip.refresh(i);
      await raf();
    }
  }

  /** One page's size and small picture. Throws if part of it is missing. */
  async function makeThumb(from: WatchedPdf, n: number) {
    const page = await from.doc.getPage(n);
    const { ptW, ptH } = pageSize(page);
    let thumbUrl = "";
    try {
      const canvas = await renderPage(page, fitScale(ptW, ptH, THUMB, 1));
      const blob = await canvasToBlob(canvas, "image/jpeg", 0.7);
      releaseCanvas(canvas);
      thumbUrl = URL.createObjectURL(blob);
    } catch {
      // A page whose preview won't render is not fatal — it still gets a
      // strip entry, and export will report properly if it fails there too.
    }
    page.cleanup();
    try {
      from.assertComplete();
    } catch (e) {
      if (thumbUrl) URL.revokeObjectURL(thumbUrl);
      throw e;
    }
    return { ptW, ptH, thumbUrl };
  }

  // ---- Missing parts ----
  //
  // pdf.js downloads character maps, symbol fonts and picture decoders when a
  // page needs one, and leaves out whatever did if it can't. A name that isn't
  // on the screen won't be marked, and a search that never got the text would
  // call it not found. pdf.js doesn't say which page suffered, so the whole
  // document is stopped: no search and no export until all of it is here.

  /** Whether everything drawn or read so far was complete. */
  function intact(): boolean {
    if (lost) return false;
    try {
      opened?.assertComplete();
      return true;
    } catch {
      lost = true;
      setLost(
        "Part of this tool didn't download, so some of this PDF may not be showing. You can't search it or create a copy until it's all here. Your boxes are kept.",
      );
      return false;
    }
  }

  function setLost(text: string) {
    const held = document.activeElement;
    lostText.textContent = text;
    lostNote.hidden = !text;
    syncControls();
    // Those two are disabled now, which would drop focus.
    if (text && (held === findBtn || held === applyBtn)) loadAgainBtn.focus();
  }

  /**
   * Open the document a second time, which downloads again what is missing.
   * A failed import() needs the page reloaded, but these are plain downloads,
   * and a reload would cost every box. Every page is drawn before the new one
   * is used, so that nothing can turn up later that wasn't on the screen.
   */
  async function loadAgain() {
    if (!lost || !sourceFile || loadAgainBtn.ariaDisabled === "true") return;
    const gen = docGen;
    loadAgainBtn.ariaDisabled = "true";
    loadAgainBtn.textContent = "Trying again…";
    let next: WatchedPdf | undefined;
    const thumbs: string[] = [];
    try {
      const bytes = new Uint8Array(await sourceFile.arrayBuffer());
      next = await openWatchedPdf(bytes, password);
      for (const pg of pages) {
        if (gen !== docGen) break;
        thumbs.push((await makeThumb(next, pg.n)).thumbUrl);
      }
    } catch (e) {
      console.error("[redact-pdf] still missing a part", e);
      thumbs.forEach((u) => u && URL.revokeObjectURL(u));
      await next?.close().catch(() => {});
      next = undefined;
    }
    loadAgainBtn.ariaDisabled = null;
    loadAgainBtn.textContent = "Try again";
    if (gen !== docGen) {
      if (next) {
        thumbs.forEach((u) => u && URL.revokeObjectURL(u));
        await next.close().catch(() => {});
      }
      return;
    }
    if (!next) {
      setLost(
        "It still didn't download. Check your connection, then try again. Your boxes are kept.",
      );
      return;
    }

    const old = opened;
    opened = next;
    pages.forEach((pg, i) => {
      if (pg.thumbUrl) URL.revokeObjectURL(pg.thumbUrl);
      pg.thumbUrl = thumbs[i];
    });
    textCache = [];
    noText.clear();
    lost = false;
    setLost("");
    await setActive(active);
    void old?.close().catch(() => {});
    updateHint(
      "All of the PDF is here now. Look through every page again, because parts of it may have been missing.",
    );
    stage.focus({ preventScroll: true });
  }

  /** Put one page on the stage at preview resolution. */
  function setActive(i: number): Promise<void> {
    view = loadView(i);
    return view;
  }

  async function loadView(i: number) {
    const pg = pages[i];
    if (!pg || !opened) return;
    active = i;
    editor.setSelected(-1);
    const gen = ++viewGen;
    viewLoading = true;
    let canvas: HTMLCanvasElement;
    try {
      const page = await opened.doc.getPage(pg.n);
      canvas = await renderPage(page, fitScale(pg.ptW, pg.ptH, stageSide()));
      page.cleanup();
    } catch (e) {
      if (gen !== viewGen) return;
      // The last page is still on the stage. Leaving it there under this
      // page's number would have people marking the wrong one.
      console.error("[redact-pdf] page failed to draw", e);
      stage.getContext("2d")!.clearRect(0, 0, stage.width, stage.height);
      setTitle();
      renderStrip();
      updateHint(
        `We couldn't show page ${i + 1}. Go to another page and come back to try again.`,
      );
      return;
    }
    if (gen !== viewGen) {
      // Someone moved on before this page was ready.
      releaseCanvas(canvas);
      return;
    }
    viewLoading = false;
    stage.style.aspectRatio = `${pg.ptW} / ${pg.ptH}`;
    putOnStage(canvas);
    tools.view.refresh(true);
    setTitle();
    renderStrip();
    updateHint();
    editor.draw();
    intact();
  }

  function putOnStage(canvas: HTMLCanvasElement) {
    if (stageImg) releaseCanvas(stageImg);
    stage.width = canvas.width;
    stage.height = canvas.height;
    stageImg = canvas;
  }

  /** How large to draw the page: more once it is zoomed in, up to a limit. */
  const stageSide = () => clamp(tools.view.pixels(), MAX_STAGE, MAX_STAGE * 2);

  /** Draw the page on the stage again if zooming has outgrown it. */
  async function sharpen() {
    await view;
    const pg = pages[active];
    if (!pg || !opened || viewLoading || busy) return;
    const scale = fitScale(pg.ptW, pg.ptH, stageSide());
    if (Math.max(pg.ptW, pg.ptH) * scale < Math.max(stage.width, stage.height) * 1.1)
      return;
    const gen = viewGen;
    try {
      const page = await opened.doc.getPage(pg.n);
      const canvas = await renderPage(page, scale);
      page.cleanup();
      while (!editor.isIdle()) await raf();
      if (gen !== viewGen) return releaseCanvas(canvas);
      putOnStage(canvas);
      editor.draw();
      intact();
    } catch (e) {
      // What's there is still right, only softer.
      console.error("[redact-pdf] could not sharpen the page", e);
    }
  }

  // ---- Export ----
  //
  // The rule that matters: a page that fails to render must never be written
  // out. A PDF that is missing one page is obvious; a PDF where one page came
  // through un-redacted is a leak that looks like success. ./pdfRaster owns
  // that rule — it writes nothing until every page has rendered.
  async function exportPdf() {
    if (totalRegions() === 0 || busy || !intact()) return;
    busy = true;
    cancelled = false;
    dropCopy();
    const total = pages.length;

    procTitle.textContent = `Redacting ${plural(total, "page")}`;
    procSub.textContent =
      "Baking the bars into the pixels and rebuilding the file";
    procMeter.hidden = false;
    offerStop("Stop", STOP_NOTE);
    setProgress(0, total, `0 of ${total}`);
    widgetTitle.textContent = "Redacting…";
    showPanel("processing");
    reveal(root, panels.processing);
    // The button that was pressed is gone; say what is happening instead.
    procTitle.focus({ preventScroll: true });
    await raf();

    // Why nothing was exported, if nothing was.
    let stopped = "";
    let failed = true;
    const marked = pages.findIndex((p) => p.regions.length > 0);
    try {
      const out = await rasterisePdf(opened!.doc, {
        dpi: dpi(),
        maxPixels: pagePixels,
        previewPage: marked,
        // The bars are composited into the page's own pixels here, at export
        // resolution. bakeRegions always returns a new canvas; pdfRaster
        // releases whichever of the two it ends up encoding.
        transform: (canvas, i) => {
          opened!.assertComplete();
          return pages[i].regions.length
            ? bakeRegions(
                canvas,
                canvas.width,
                canvas.height,
                pages[i].regions,
                "blackout",
                1,
              )
            : canvas;
        },
        onProgress: (done) =>
          setProgress(
            done,
            total,
            done < total ? `${done + 1} of ${total}` : "",
          ),
        shouldCancel: () => cancelled,
      });

      if (!out.ok) {
        failed = false;
        stopped =
          "Stopped. Nothing was exported, and your boxes are still here.";
      } else {
        const stem = (sourceFile?.name ?? "document").replace(/\.pdf$/i, "");
        result = {
          blob: new Blob([out.bytes as BlobPart], { type: "application/pdf" }),
          // Not the name of one that was downloaded before, or the browser
          // would number this one and leave the two hard to tell apart.
          name: uniqueName(`${stem}-redacted.pdf`, new Set(handedOut)),
        };
        const check = await readBack(result.blob, total);
        if (check.result === "text" || check.result === "pages") {
          dropCopy();
          stopped = describeFailure(check, total);
        } else showDone(out.preview, marked, check.result);
      }
    } catch (e) {
      // The user gets plain language; a developer gets the cause. Swallowing it
      // entirely makes an export failure impossible to diagnose from a bug
      // report, and there is nothing sensitive in a canvas or pdf-lib error.
      console.error("[redact-pdf] export failed", e);
      stopped =
        e instanceof PartLoadError
          ? "Part of this tool didn't download, so nothing was exported. Your boxes are still here."
          : `We couldn't finish redacting that document, so nothing was exported. Your boxes are still here. ${dpi() > DPI_STANDARD ? "Try the Standard quality setting, which uses less memory." : "Your browser may be short of memory: close other tabs, then try again."}`;
    } finally {
      busy = false;
      if (cancelRow) cancelRow.hidden = true;
    }
    if (!stopped) return;

    // Back to the editor, never showError: its only exit is reset(), which
    // would throw away every box the user drew.
    await backToEditor(stopped, failed);
  }

  const STOP_NOTE = cancelNote.textContent!.trim();

  function offerStop(label: string, note: string) {
    if (!cancelRow || !cancelBtn) return;
    cancelBtn.textContent = label;
    cancelNote.textContent = note;
    cancelRow.hidden = false;
  }

  /** Check the copy, saying so if it takes long enough to notice. */
  async function readBack(copy: Blob, total: number): Promise<CopyCheck> {
    checking = new AbortController();
    // The copy exists now, so Stop would no longer do what it says.
    if (document.activeElement === cancelBtn)
      procTitle.focus({ preventScroll: true });
    if (cancelRow) cancelRow.hidden = true;
    let done = 0;
    let shown = false;
    const progress = () => setProgress(done, total, `${done + 1} of ${total}`);
    const timer = setTimeout(() => {
      shown = true;
      procTitle.textContent = "Checking the copy";
      procSub.textContent = "Opening it again to count its pages and look for text";
      progress();
      offerStop(
        "Skip the check",
        "Your copy is finished. You can download it without this check.",
      );
    }, 300);
    try {
      return await checkCopy(copy, {
        pages: total,
        signal: checking.signal,
        onProgress: (n) => {
          done = n;
          if (shown) progress();
        },
      });
    } finally {
      clearTimeout(timer);
      checking = null;
    }
  }

  /** Why a finished copy was thrown away, and what to do about it. */
  function describeFailure(
    check: Extract<CopyCheck, { result: "text" | "pages" }>,
    total: number,
  ): string {
    const what =
      check.result === "pages"
        ? `it has ${plural(check.found, "page")} instead of ${total}`
        : total > 1
          ? `page ${check.page} still has text in it`
          : "it still has text in it";
    return `We checked the copy and ${what}, so you can't download it. Your boxes are still here. Create the copy again. If this happens again, try another browser, and don't send the PDF until a copy passes.`;
  }

  /** Same page, same place, with focus on the button that was pressed. */
  async function backToEditor(note?: string, alert = false) {
    showPanel("editor");
    setTitle();
    refresh();
    window.scrollTo({ top: editorScroll, behavior: "instant" });
    applyBtn.focus({ preventScroll: true });
    // A live region only speaks about changes made while it is showing.
    await raf();
    if (note) {
      updateHint(note, alert);
      // On a phone it can be a screen away from the button.
      editorHint.scrollIntoView({ block: "nearest", behavior: "instant" });
      // Safari doesn't leave room for the button over the end of the screen.
      const under =
        editorHint.getBoundingClientRect().bottom -
        applyBtn.parentElement!.getBoundingClientRect().top;
      if (under > 0)
        window.scrollBy({ top: under + 8, behavior: "instant" });
    }
    if (!intact()) loadAgainBtn.focus({ preventScroll: true });
  }

  // ---- Review ----
  //
  // A one-page document goes straight to the export: the page is on screen,
  // with its boxes. In a longer one, most of it isn't.
  let editorScroll = 0;

  function create() {
    if (totalRegions() === 0 || busy || finding || !intact()) return;
    editorScroll = window.scrollY;
    if (pages.length < 2) return void exportPdf();
    const boxes = pages.map((p) => p.regions.length);
    renderReview(reviewList, reviewGroups(boxes, noText, searches), boxes, (i) =>
      void leaveFor(i),
    );
    reviewSearch.hidden = searches.any;
    reviewCost.textContent = describeCost();
    widgetTitle.textContent = sourceFile?.name ?? "Your PDF";
    showPanel("review");
    reviewTitle.focus({ preventScroll: true });
    reveal(root, panels.review);
  }

  /** Back to the editor, on a page someone wants to look at again. */
  async function leaveFor(i: number, note?: string) {
    showPanel("editor");
    if (i !== active) await setActive(i);
    else setTitle();
    refresh(note);
    stage.focus({ preventScroll: true });
    reveal(root, panels.editor);
  }

  // ---- The finished copy ----
  const copyPreview = createCopyPreview({
    figure: q('[data-el="done-preview"]'),
    nav: q('[data-el="done-nav"]'),
  });

  /** Forget the last copy, so it can't be downloaded in place of a newer one. */
  function dropCopy() {
    result = null;
    copyPreview.close();
  }

  function keepEditing() {
    const at = copyPreview.page();
    dropCopy();
    void leaveFor(
      at,
      "Your boxes are as you left them. Create a new copy when you've changed them.",
    );
  }

  function showDone(
    preview: Blob | null,
    previewPage: number,
    check: "clean" | "unknown" | "skipped",
  ) {
    if (!result) return;
    copyPreview.open(
      result.blob,
      preview,
      previewPage,
      pages.length,
      pages.length > 1
        ? `Page ${previewPage + 1} of ${pages.length}, the first one with a box`
        : "",
    );
    checkName.textContent = result.name;
    doneOld.hidden = !handedOut.size;
    doneOld.textContent = handedOut.size
      ? "This replaces the copy you downloaded earlier. Delete that one, so it isn't sent by mistake."
      : "";
    const clean = check === "clean";
    panels.done.dataset.check = check;
    doneTitle.textContent = clean
      ? "Your redacted PDF is ready"
      : "Your redacted PDF is made, but not checked";
    const n = pages.length;
    doneCheck.textContent = clean
      ? `We opened the copy again: it has ${n === 1 ? "1 page, with no" : `${n} pages, and none has`} text that can be selected or searched.`
      : `${check === "skipped" ? "You skipped the check, so we don't know if this copy has any text left in it." : "We couldn't check if this copy has any text left in it."} You can still download it, but use the checker below before you send it.`;
    doneSub.textContent =
      `${pl(totalRegions(), "box", "boxes")} on ` +
      (pages.length > 1
        ? `${markedPages()} of ${pages.length} pages`
        : "1 page") +
      (clean
        ? ". What was under them isn't in this copy, and your original is unchanged."
        : ". Your original is unchanged.");
    doneFile.textContent = `${result.name} · ${formatBytes(result.blob.size)}`;
    doneStatus.textContent = "";
    downloadLabelEl.textContent = "Download redacted PDF";
    widgetTitle.textContent = "Ready to download";
    showPanel("done");
    doneTitle.focus({ preventScroll: true });
    reveal(root, doneActions);
  }

  function saveBlob(blob: Blob, name: string) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  }

  // ---- Find and black out ----
  //
  // Search every page's text (and form-field values) for what the user typed
  // and the patterns they ticked, and put a box over each match. The boxes are
  // ordinary regions, so they can be moved, resized, deleted and undone like
  // drawn ones; each carries its match's group key, which is what the results
  // list counts and what its remove buttons act on.
  //
  // Search is an aid, not a guarantee, and the copy says so every time: it
  // can't see text inside images, and a page whose text can't be read is
  // reported by number rather than silently skipped.

  function chosenKinds(): PatternKind[] {
    return kindBoxes
      .filter((b) => b.checked)
      .map((b) => b.dataset.findKind as PatternKind);
  }

  function resetFindUi() {
    finding = false;
    lastFind = null;
    shownHit = new Map();
    findInput.value = "";
    findLabel.textContent = "Find & black out";
    findStatus.hidden = true;
    findStatus.textContent = "";
    findWarn.hidden = true;
    findWarn.textContent = "";
    findList.hidden = true;
    findList.replaceChildren();
    findClear.hidden = true;
  }

  function setFindStatus(text: string) {
    findStatus.textContent = text;
    findStatus.hidden = !text;
  }

  function listPages(ns: number[]): string {
    return `${ns.length === 1 ? "page" : "pages"} ${listNumbers(ns)}`;
  }

  function nounFor(kind: FindKind, n: number): string {
    if (kind === "text") return n === 1 ? "match" : "matches";
    const p = PATTERN_KINDS.find((k) => k.kind === kind)!;
    return n === 1 ? p.noun[0] : p.noun[1];
  }

  const chevron = (d: string) =>
    `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${d}"></path></svg>`;

  /** One occurrence of a match, and the page (0-based) it's on. */
  interface Hit {
    hit: number;
    page: number;
  }

  /** The boxes that came from the last search, as something to compare. */
  function foundBoxes(keys: Set<string>) {
    const on: number[] = [];
    const all = pages.flatMap((pg, i) =>
      pg.regions
        .filter((r) => r.found && keys.has(r.found))
        .map((r) => {
          if (on[on.length - 1] !== i + 1) on.push(i + 1);
          return [i, r.x, r.y, r.w, r.h].join();
        }),
    );
    return { count: all.length, on, state: all.join(";") };
  }

  /**
   * Bring the search summary and its warning up to date with the boxes.
   *
   * The summary counts matches while every box is where the search put it.
   * After an edit it counts boxes, because half of a wrapped match can be gone
   * and "5 matches blacked out" would then be untrue.
   */
  function renderFindStatus() {
    if (!lastFind || finding) return;
    const { count, on, state } = foundBoxes(lastFind.keys);
    if (state === lastFind.was) setFindStatus(lastFind.text);
    else {
      const left = count
        ? `${pl(count, "box", "boxes")} from your last search ${count === 1 ? "is" : "are"} ${pages.length > 1 ? `on ${listPages(on)}` : "on the page"}.`
        : "None of the boxes from your last search are left.";
      setFindStatus(`${left} ${lastFind.tail}`.trim());
    }

    const { unreadable } = lastFind;
    findWarn.hidden = !unreadable.length;
    if (!unreadable.length) return;
    const one = unreadable.length === 1;
    const them = one ? "it" : "them";
    const said =
      pages.length === 1
        ? "This page has no text the tool can read, so search can't see what's on it. If it's a scan, draw boxes over it by hand."
        : `${listPages(unreadable).replace(/^p/, "P")} ${one ? "has" : "have"} no text the tool can read, so search can't see what's on ${them}. If ${one ? "it's a scan" : "they're scans"}, draw boxes by hand.`;
    // Only ever points out pages with nothing on them. A page with a box isn't
    // called done, because one box says nothing about the rest of the page.
    const bare = unreadable.filter((n) => !pages[n - 1].regions.length);
    const todo = !bare.length
      ? ""
      : bare.length === unreadable.length
        ? ` There are no boxes on ${them} yet.`
        : ` There are no boxes on ${listPages(bare)} yet.`;
    if (findWarn.textContent !== said + todo) findWarn.textContent = said + todo;
  }

  /** Put one occurrence on the stage, selected. */
  async function showHit(key: string, h: Hit, which: string) {
    shownHit.set(key, h.hit);
    if (h.page !== active) await setActive(h.page);
    editor.setSelected(regions().findIndex((r) => r.hit === h.hit));
    renderFindList();
    tools.showSelected();
    updateHint(
      `${which} for “${foundInfo.get(key)?.text.replace(/\s+/g, " ")}”${onPage()}. Move, resize or delete its box if it's wrong.`,
    );
    editor.draw();
  }

  /** Rebuild the results list from the boxes as they are now. */
  function renderFindList() {
    const groups = new Map<
      string,
      { boxes: number; pages: number[]; hits: Hit[] }
    >();
    pages.forEach((pg, i) => {
      for (const r of pg.regions) {
        if (!r.found) continue;
        const g = groups.get(r.found) ?? { boxes: 0, pages: [], hits: [] };
        g.boxes++;
        if (g.pages[g.pages.length - 1] !== i + 1) g.pages.push(i + 1);
        if (!g.hits.some((h) => h.hit === r.hit))
          g.hits.push({ hit: r.hit!, page: i });
        groups.set(r.found, g);
      }
    });
    renderFindStatus();

    // The rows are rebuilt, so put focus back on the control it was on. If
    // that row has gone, the next one takes its place.
    const held = document.activeElement;
    const heldRow = held?.closest<HTMLElement>("[data-row]") ?? null;
    const heldAct =
      held instanceof HTMLElement && findList.contains(held)
        ? held.dataset.act
        : undefined;
    const heldAt = heldRow ? [...findList.children].indexOf(heldRow) : -1;
    const heldKey = heldRow?.dataset.row;
    const heldClear = held === findClear;
    findList.replaceChildren();
    findList.hidden = groups.size === 0;
    findClear.hidden = groups.size === 0;
    for (const [key, g] of groups) {
      const info = foundInfo.get(key);
      if (!info) continue;
      const text = info.text.replace(/\s+/g, " ");
      const li = document.createElement("li");
      li.dataset.row = key;
      const button = (act: string, className: string, label: string) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = className;
        b.dataset.act = act;
        b.setAttribute("aria-label", label);
        return b;
      };

      const total = g.hits.length;
      const at = g.hits.findIndex((h) => h.hit === shownHit.get(key));
      const go = (i: number) => {
        const h = g.hits[(i + total) % total];
        const which =
          total > 1 ? `Match ${g.hits.indexOf(h) + 1} of ${total}` : "The match";
        void edit(() => showHit(key, h, which));
      };

      const where = pages.length > 1 ? `, ${listPages(g.pages)}` : "";
      const label =
        info.kind === "text"
          ? "Your search"
          : nounFor(info.kind, 1).replace(/^./, (c) => c.toUpperCase());
      const t = document.createElement("span");
      t.className = "find-text";
      t.textContent = text;
      const meta = document.createElement("span");
      meta.className = "find-meta";
      meta.textContent = `${label} · ${pl(g.boxes, "box", "boxes")}${where}`;
      const jump = button(
        "show",
        "find-jump",
        `${text}: ${meta.textContent}. Show ${total > 1 ? `match ${Math.max(at, 0) + 1} of ${total}` : "it"}`,
      );
      jump.append(t, meta);
      jump.addEventListener("click", () => go(Math.max(at, 0)));
      li.append(jump);

      const acts = document.createElement("div");
      acts.className = "find-acts";
      if (total > 1) {
        const prev = button("prev", "find-step", `Previous match for ${text}`);
        prev.innerHTML = chevron("M15 6l-6 6 6 6");
        prev.addEventListener("click", () => go(at < 0 ? -1 : at - 1));
        const pos = document.createElement("span");
        pos.className = "find-pos";
        pos.textContent = at < 0 ? pl(total, "match", "matches") : `${at + 1} of ${total}`;
        const next = button("next", "find-step", `Next match for ${text}`);
        next.innerHTML = chevron("M9 6l6 6-6 6");
        next.addEventListener("click", () => go(at + 1));
        acts.append(prev, pos, next);
      }
      const removeLabel =
        g.boxes === 1
          ? "Remove box"
          : `Remove ${g.boxes === 2 ? "both" : `all ${g.boxes}`} boxes`;
      const x = button("remove", "find-x", `${removeLabel} over ${text}`);
      x.textContent = removeLabel;
      x.addEventListener("click", () =>
        void edit(() => removeFound((k) => k === key)),
      );
      acts.append(x);
      li.append(acts);
      findList.appendChild(li);
    }

    if (heldAct || heldClear) {
      const rows = [...findList.querySelectorAll<HTMLElement>("[data-row]")];
      const row =
        rows.find((r) => r.dataset.row === heldKey) ??
        rows[Math.min(heldAt, rows.length - 1)];
      const back = heldClear && !findClear.hidden ? findClear : null;
      (
        back ??
        row?.querySelector<HTMLElement>(`[data-act="${heldAct}"]`) ??
        row?.querySelector<HTMLElement>('[data-act="show"]') ??
        findInput
      ).focus({ preventScroll: true });
    }
  }

  function removeFound(which: (key: string) => boolean) {
    for (const pg of pages) {
      pg.regions = pg.regions.filter((r) => !(r.found && which(r.found)));
    }
    changed("removing found boxes");
  }

  /** Is an image-only page (probably a scan) or a genuinely blank one? */
  async function pageHasInk(i: number): Promise<boolean> {
    const pg = pages[i];
    const page = await opened!.doc.getPage(pg.n);
    try {
      const c = await renderPage(page, fitScale(pg.ptW, pg.ptH, 200, 1));
      const inked = hasInk(c);
      releaseCanvas(c);
      return inked;
    } finally {
      page.cleanup();
    }
  }

  async function runFind() {
    if (finding) {
      stopFind = true;
      return;
    }
    if (!opened || busy || !pages.length || !intact()) return;
    const query = findInput.value.trim();
    const kinds = chosenKinds();
    if (!kinds.length && query.length < 2) {
      setFindStatus(
        query
          ? "Type at least two characters to search for."
          : "Type a name, number or phrase, or tick one of the options.",
      );
      return;
    }

    const gen = docGen;
    const from = opened;
    finding = true;
    stopFind = false;
    findLabel.textContent = "Stop searching";
    findWarn.hidden = true;
    lastFind = null;
    syncControls();

    const added: { page: number; rects: Rect[] }[] = [];
    const keys = new Set<string>();
    const unreadable: number[] = [];
    let matches = 0;
    let searched = 0;
    let failed = false;
    let missing = false;

    try {
      for (let i = 0; i < pages.length; i++) {
        if (stopFind || gen !== docGen) break;
        if (pages.length > 1) setFindStatus(`Searching page ${i + 1} of ${pages.length}…`);
        await raf();
        const pg = pages[i];
        const page = await from.doc.getPage(pg.n);
        try {
          const pt = textCache[i] ?? (await readPageText(page));
          if (gen !== docGen) break;
          from.assertComplete();
          textCache[i] = pt;
          const blind =
            pt.readable === "garbled" ||
            (pt.readable === "none" && (await pageHasInk(i)));
          from.assertComplete();
          if (blind) {
            unreadable.push(i + 1);
            noText.add(i);
          }
          const found = findMatches(pt.text, query, kinds, pt.mayWrap);
          if (found.length) {
            // Boxes are fitted to the ink at twice the editor's resolution:
            // at 1×, a word space in a tight face is only a pixel or two
            // wider than the gap between letters, too close to tell apart.
            const scale = fitScale(pg.ptW, pg.ptH, MAX_STAGE * 2);
            const canvas = await renderPage(page, scale);
            const ink = inkOf(canvas);
            releaseCanvas(canvas);
            from.assertComplete();
            const vp = page.getViewport({ scale });
            const rects: Rect[] = [];
            for (const m of found) {
              const key = groupKey(m);
              keys.add(key);
              // A search's row shows what was typed, not how the page spaced it.
              if (!foundInfo.has(key))
                foundInfo.set(key, { kind: m.kind, text: m.kind === "text" ? query.trim() : m.text });
              const hit = ++lastHit;
              for (const r of boxesFor(pt, m, vp, ink)) {
                if (r.w > 0 && r.h > 0) rects.push({ ...r, found: key, hit });
              }
              matches++;
            }
            added.push({ page: i, rects });
          }
        } finally {
          page.cleanup();
        }
        searched = i + 1;
      }
    } catch (e) {
      console.error("[redact-pdf] find failed", e);
      failed = true;
      missing = e instanceof PartLoadError;
    }

    if (gen !== docGen) return; // the document went away mid-search

    // Mutating a page's regions mid-drag would corrupt the editor's indices.
    while (!editor.isIdle()) await raf();
    await view;
    if (gen !== docGen) return;

    // Searching again for the same thing re-finds it rather than doubling up.
    // Only on the pages this search got to, or stopping it early would uncover
    // the rest, and never a box someone has since adjusted to cover more.
    for (const pg of pages.slice(0, searched)) {
      pg.regions = pg.regions.filter(
        (r) => !(r.found && !r.adjusted && keys.has(r.found)),
      );
    }
    for (const { page, rects } of added) {
      const here = pages[page].regions;
      const kept = here.filter((r) => r.adjusted);
      for (const r of rects) {
        const by = kept.find((k) => k.found === r.found && contains(k, r));
        // The kept box now stands for this occurrence, along with any other
        // line of it that was found again.
        if (by) by.hit = r.hit;
        else here.push(r);
      }
    }

    finding = false;
    stopFind = false;
    findLabel.textContent = "Find & black out";
    searches.add(query, kinds, searched);

    const stoppedEarly = searched < pages.length;
    const what = query && !kinds.length ? `“${query}”` : "anything";
    const check =
      "Check every page before you download: search can't see text inside pictures, and a pattern can miss a number written an unusual way.";
    let status: string;
    let tail = check;
    if (failed) {
      tail = `The search failed${searched ? ` after page ${searched}` : ""}, so check the rest by hand.`;
      status = missing
        ? `The search stopped${searched ? ` after page ${searched}` : ""}, because part of this tool didn't download. Any boxes added so far are on the pages.`
        : `Something went wrong while searching${searched ? ` after page ${searched}` : ""}. Any boxes added so far are on the pages. Draw the rest by hand.`;
    } else if (!matches) {
      status = stoppedEarly
        ? `Stopped after ${plural(searched, "page")}. Nothing found so far.`
        : `Didn't find ${what}${pages.length > 1 ? ` in ${plural(pages.length, "page")}` : ""}.`;
    } else {
      const onPages = added.length;
      status =
        `Blacked out ${pl(matches, "match", "matches")}` +
        (pages.length > 1 ? ` on ${plural(onPages, "page")}` : "") +
        (stoppedEarly ? `, then stopped after page ${searched}` : "") +
        `. ${check}`;
      if (stoppedEarly) tail = `It stopped after page ${searched}. ${check}`;
    }
    lastFind = {
      keys,
      text: status,
      was: foundBoxes(keys).state,
      tail,
      unreadable,
    };
    changed("the search");
    intact();
  }

  // ---- Reset ----
  async function releaseDoc() {
    docGen++;
    viewGen++;
    viewLoading = false;
    stopFind = true;
    history.reset();
    textCache = [];
    foundInfo = new Map();
    searches.reset();
    noText.clear();
    handedOut = new Set();
    locked = false;
    password = undefined;
    lost = false;
    lostNote.hidden = true;
    dropCopy();
    resetFindUi();
    for (const p of pages) if (p.thumbUrl) URL.revokeObjectURL(p.thumbUrl);
    pages = [];
    if (stageImg) {
      releaseCanvas(stageImg);
      stageImg = null;
    }
    if (opened) {
      const o = opened;
      opened = null;
      await o.close().catch(() => {});
    }
  }

  async function reset() {
    await releaseDoc();
    sourceFile = null;
    active = -1;
    editor.setSelected(-1);
    strip.hidden = true;
    pageStrip.clear();
    tools.view.reset();
    widgetTitle.textContent = restingTitle;
    showPanel("drop");
    reveal(root, panels.drop);
    browseBtn.focus({ preventScroll: true });
  }

  /** `reload`: only loading the page again can help, so offer that instead. */
  function showError(title: string, message: string, reload = false) {
    void releaseDoc();
    errTitle.textContent = title;
    errMessage.textContent = message;
    errAnother.hidden = reload;
    reloadBtn.hidden = !reload;
    widgetTitle.textContent = "Something went wrong";
    showPanel("error");
    errTitle.focus({ preventScroll: true });
    reveal(root, panels.error);
  }

  // ---- Wiring ----
  qualityInput.addEventListener("change", () => syncControls());

  undoBtn.addEventListener("click", () => void edit(undo));
  clearBtn.addEventListener("click", () =>
    void edit(() => {
      pages[active].regions = [];
      changed(`clearing ${pages.length > 1 ? `page ${active + 1}` : "the page"}`);
    }),
  );

  // Headers, footers and address blocks sit at the same place on every page of
  // a document, which makes this far more useful here than it is on a batch of
  // photos. Boxes are normalised, so it survives mixed page sizes.
  applyAllBtn.addEventListener("click", () =>
    void edit(() => {
      const n = regions().length;
      if (!n) return;
      const to = copyRegions(pages[active], pages);
      const boxes = pl(n, "box", "boxes");
      changed(
        `copying ${boxes} to ${plural(to, "page")}`,
        to
          ? `Copied ${boxes} to ${plural(to, "other page")}. ${mixedPages() || "Check each page, because the same place can hold something else there."}`
          : "Every other page already has these boxes, so nothing was added.",
      );
    }),
  );

  applyBtn.addEventListener("click", create);
  q('[data-el="review-create"]').addEventListener("click", () =>
    void (intact() ? exportPdf() : backToEditor()),
  );
  q('[data-el="review-back"]').addEventListener("click", () =>
    void backToEditor(),
  );
  q('[data-el="keep-editing-btn"]').addEventListener("click", keepEditing);
  findBtn.addEventListener("click", () => void runFind());
  findForm.addEventListener("submit", (e) => {
    e.preventDefault();
    if (!finding) void runFind();
  });
  findClear.addEventListener("click", () =>
    void edit(() => removeFound(() => true)),
  );
  cancelBtn?.addEventListener("click", () => {
    if (checking) checking.abort();
    else cancelled = true;
  });
  downloadBtn.addEventListener("click", () => {
    if (!result) return;
    saveBlob(result.blob, result.name);
    handedOut.add(result.name.toLowerCase());
    // All the page can know is that it asked. The browser may still prompt,
    // block it, or be told to cancel.
    doneStatus.textContent = `Download started: ${result.name}. If it doesn't appear in your downloads, press Download again.`;
    downloadLabelEl.textContent = "Download again";
  });
  loadAgainBtn.addEventListener("click", () => void loadAgain());
  reloadBtn.addEventListener("click", async () => {
    if (!(await reloadPage()))
      errMessage.textContent =
        "There's still no connection. Your file is fine: try again once you're back online.";
  });
  anotherBtn.addEventListener("click", () => void reset());
  tryAnotherBtns.forEach((b) => b.addEventListener("click", () => void reset()));

  pwForm.addEventListener("submit", (e) => {
    e.preventDefault();
    const pw = pwInput.value;
    if (!pw) return;
    void openAndBuild(pw);
  });
  pwCancelBtn.addEventListener("click", () => void reset());

  // ---- Drop zone ----
  // One document in, one out — so only the first file of a multi-file drop.
  createDropzone({
    dropzone,
    fileInput,
    browseBtn,
    dzTitle,
    idleLabel: "Drag & drop your PDF",
    dropLabel: "Drop to open your PDF",
    onFiles: (files) => void acceptFile(files[0]),
  });

  if (exampleBtn) {
    exampleBtn.addEventListener("click", (e) => {
      // The area around it opens the file picker.
      e.stopPropagation();
      void openExample();
    });
    exampleBtn.disabled = false;
  }

  updateHint();
}
