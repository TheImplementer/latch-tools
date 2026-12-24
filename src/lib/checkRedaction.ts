// -----------------------------------------------------------------------
// /check-pdf-redaction/: open a redacted PDF and say which pages still have
// something under a box.
//
// The detection is in ./coverCheck, along with the rule this controller also
// keeps: it says where, never what. No text from the file is shown, logged or
// put in the page, even when the check finds plenty.
//
// The pictures in the report are the page as anyone already sees it, boxes
// and all, with an outline round each place that was flagged.
//
// It never gives a result for a file it couldn't fully look at. pdf.js returns
// a page with text or pictures missing when it can't download what they need,
// so the PDF is opened through ./pdfWatch, which knows when that happened.
// -----------------------------------------------------------------------

import {
  checkPage,
  isLeak,
  type CoverFinding,
  type CoverKind,
  type PageCheck,
} from "./coverCheck";
import { createDropzone } from "./dropzone";
import { showName } from "./fileName";
import { LOAD_FAILED_TITLE, PartLoadError, loadPart } from "./loadPart";
import { PdfOpenError, fitScale, pageSize, renderPage } from "./pdf";
import { canvasToBlob } from "./pdfRaster";
import { openWatchedPdf, type WatchedPdf } from "./pdfWatch";
import { plural, raf, releaseCanvas } from "./regions";

type Panel = "drop" | "password" | "options" | "processing" | "done" | "error";

const MAX_SIZE_MB = 100;
const MAX_SIZE_BYTES = MAX_SIZE_MB * 1024 * 1024;
const MAX_PAGES = 150;
const THUMB_PX = 220;
const REPORT_PX = 420;
/** Pages shown one by one; the rest are listed by number. */
const MAX_ROWS = 12;

/**
 * Not LOAD_FAILED_MESSAGE, which starts "Your file is fine". Here that would
 * read as the answer to the question people came with.
 */
const NOT_CHECKED =
  "This PDF hasn't been checked, so there's no result for it yet. The tool needs to download some code to read a file, and that didn't work. Check your connection, reload the page and check the PDF again.";

/** What the last step of a check needs, fetched before the first. */
const loadInspector = () =>
  loadPart(async () => {
    const [{ inspect }] = await Promise.all([
      import("./pdfMetadata"),
      import("pdf-lib"),
    ]);
    return inspect;
  });

interface PageResult extends PageCheck {
  page: number;
  picture: Blob | null;
}

function formatBytes(b: number): string {
  if (b < 1024) return b + " B";
  if (b < 1024 * 1024) return (b / 1024).toFixed(1) + " KB";
  return (b / (1024 * 1024)).toFixed(1) + " MB";
}

/** "1, 3 and 4" */
function listOf(items: (string | number)[]): string {
  return items.length < 2
    ? String(items[0] ?? "")
    : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

const onPages = (pages: number[]) =>
  `${pages.length === 1 ? "page" : "pages"} ${listOf(pages)}`;

/**
 * Which document properties a file has, by kind and never by value. Nearly
 * every PDF names the software that made it and a date, including a copy
 * redacted here, so an author is only mentioned when there is one.
 */
const PROPERTY_KINDS: [labels: string[], kind: string][] = [
  [["Title"], "a title"],
  [["Author"], "the author"],
  [["Subject"], "a subject"],
  [["Keywords"], "keywords"],
  [["Made with", "Converted by"], "the software that made it"],
  [["Created", "Last changed"], "dates"],
  [["Edit history"], "an edit history"],
];
function propertyKinds(props: { label: string; value: string }[]): string[] {
  const held = new Set(
    props.filter((p) => p.value.trim()).map((p) => p.label),
  );
  const out: string[] = [];
  for (const [labels, kind] of PROPERTY_KINDS) {
    // delete() on every label, so what is left over is only the unknown ones.
    if (labels.filter((l) => held.delete(l)).length) out.push(kind);
  }
  // A custom property's name comes from the file, so it isn't repeated.
  if (held.size) out.push("other details");
  return out;
}

/** What one kind of finding means, in words that give nothing away. */
function describe(kind: CoverKind, n: number): string {
  const places = n === 1 ? "one place" : `${n} places`;
  switch (kind) {
    case "text":
      return `Text is still there under a solid box, in ${places}. It can be selected, copied or searched for.`;
    case "field":
      return `${n === 1 ? "A filled-in form field sits" : `${n} filled-in form fields sit`} under a box, with the answer still stored in the file.`;
    case "unapplied":
      return `${n === 1 ? "An area is" : `${n} areas are`} marked for redaction, but the redaction was never applied, so nothing has been removed.`;
    case "image":
      return `A picture carries on underneath a black box, in ${places}. Taking the box off shows the rest of it.`;
    case "unseen":
      return `There is text here that doesn't show on the page, in ${places}. It may have been whited out, made invisible or cropped off. Some files have it for harmless reasons, such as text recognition on a scan.`;
  }
}

export function initCheckRedactionWidget(root: HTMLElement): void {
  const q = <T extends HTMLElement = HTMLElement>(sel: string) =>
    root.querySelector(sel) as T;

  // ---- Elements ----
  const panels: Record<Panel, HTMLElement> = {
    drop: q('[data-panel="drop"]'),
    password: q('[data-panel="password"]'),
    options: q('[data-panel="options"]'),
    processing: q('[data-panel="processing"]'),
    done: q('[data-panel="done"]'),
    error: q('[data-panel="error"]'),
  };
  const widgetTitle = q('[data-el="widget-title"]');
  const fileThumb = q('[data-el="file-thumb"]');
  const fileName = q('[data-el="file-name"]');
  const fileSub = q('[data-el="file-sub"]');
  const optionsNote = q('[data-el="options-note"]');
  const applyBtn = q<HTMLButtonElement>('[data-el="apply-btn"]');
  const procTitle = q('[data-el="proc-title"]');
  const procSub = q('[data-el="proc-sub"]');
  const procMeter = q('[data-el="proc-meter"]');
  const browseBtn = q('[data-el="browse-btn"]');
  const procBar = q('[data-el="proc-bar"]');
  const procFill = q('[data-el="proc-fill"]');
  const procCount = q('[data-el="proc-count"]');
  const procPct = q('[data-el="proc-pct"]');
  const cancelRow = q('[data-el="cancel-row"]');
  const cancelBtn = q<HTMLButtonElement>('[data-el="cancel"]');
  const pwForm = q<HTMLFormElement>('[data-el="pw-form"]');
  const pwInput = q<HTMLInputElement>('[data-el="pw-input"]');
  const pwMessage = q('[data-el="pw-message"]');
  const errTitle = q('[data-el="err-title"]');
  const errMessage = q('[data-el="err-message"]');
  const report = q('[data-el="report"]');
  const title = q('[data-el="cr-title"]');
  const sub = q('[data-el="cr-sub"]');
  const rows = q('[data-el="cr-pages"]');
  const more = q('[data-el="cr-more"]');
  const also = q('[data-el="cr-also"]');
  const alsoText = q('[data-el="cr-also-text"]');
  const fixLink = q('[data-el="fix-link"]');

  const initialTitle = widgetTitle.textContent?.trim() || "Check this PDF";

  // ---- State ----
  let sourceFile: File | null = null;
  let opened: WatchedPdf | null = null;
  let encrypted = false;
  let cancelled = false;
  let busy = false;
  let urls: string[] = [];

  function showPanel(name: Panel) {
    for (const [k, el] of Object.entries(panels)) el.hidden = k !== name;
  }
  function note(text: string | null) {
    optionsNote.textContent = text ?? "";
    optionsNote.hidden = !text;
  }
  function picture(blob: Blob, alt: string): HTMLImageElement {
    const url = URL.createObjectURL(blob);
    urls.push(url);
    const img = document.createElement("img");
    img.src = url;
    img.alt = alt;
    img.decoding = "async";
    return img;
  }

  // ---- Intake ----
  async function acceptFile(file: File) {
    if (file.type !== "application/pdf" && !/\.pdf$/i.test(file.name)) {
      showError(
        "That isn't a PDF",
        "This checker reads PDF files. For a Word document, export it to PDF first and check the PDF you plan to send.",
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
    await open();
  }

  /** `password` only arrives on a retry from the password panel. */
  async function open(password?: string) {
    if (!sourceFile) return;
    procTitle.textContent = "Opening your PDF";
    procSub.textContent = "Reading the file…";
    procMeter.hidden = true;
    cancelRow.hidden = true;
    widgetTitle.textContent = "Opening…";
    showPanel("processing");
    await raf();
    await release();

    let next: WatchedPdf;
    try {
      await loadInspector();
      next = await openWatchedPdf(
        new Uint8Array(await sourceFile.arrayBuffer()),
        password,
      );
    } catch (e) {
      openFailed(e);
      return;
    }
    const pages = next.doc.numPages;
    if (pages > MAX_PAGES) {
      await next.close().catch(() => {});
      showError(
        "That PDF is too long",
        `It has ${pages} pages and this tool handles up to ${MAX_PAGES}. Split it first, then check each part.`,
      );
      return;
    }
    opened = next;
    const info = (await next.doc.getMetadata().catch(() => null))?.info as
      | { EncryptFilterName?: string | null }
      | undefined;
    encrypted = !!info?.EncryptFilterName;

    const thumb = await snapshot(1, THUMB_PX, []).catch(() => null);
    if (isIncomplete()) {
      showNotChecked();
      return;
    }
    fileThumb.replaceChildren(...(thumb ? [picture(thumb, "")] : []));
    showName(fileName, sourceFile.name);
    fileSub.textContent = `${formatBytes(sourceFile.size)} · ${plural(pages, "page")}`;
    note(null);
    widgetTitle.textContent = "Ready to check";
    showPanel("options");
  }

  /** Whether pdf.js went without something it needed for this file. */
  function isIncomplete(): boolean {
    try {
      opened?.assertComplete();
      return false;
    } catch {
      return true;
    }
  }

  function showNotChecked() {
    showError(LOAD_FAILED_TITLE, NOT_CHECKED);
    // EarlyFiles.astro handles the click.
    const reload = document.createElement("button");
    reload.type = "button";
    reload.className = "btn-link";
    reload.dataset.reload = "";
    reload.textContent = "Reload the page";
    errMessage.append(" ", reload);
  }

  function openFailed(e: unknown) {
    if (e instanceof PartLoadError) {
      showNotChecked();
      return;
    }
    const reason = e instanceof PdfOpenError ? e.reason : "load";
    if (reason === "password" || reason === "wrong-password") {
      pwMessage.textContent =
        reason === "wrong-password"
          ? "That password didn't work. Check it and try again."
          : "Enter its password to open it. The password stays in your browser.";
      pwInput.value = "";
      widgetTitle.textContent = "Password needed";
      showPanel("password");
      pwInput.focus();
      return;
    }
    showError(
      "We couldn't open that PDF",
      reason === "corrupt"
        ? "The file appears to be damaged or isn't really a PDF. Try re-saving or re-exporting it, then open it here again."
        : "Something went wrong while reading the file. Try again, or try a different PDF.",
    );
  }

  /** The page as it looks, with an outline round each flagged place. */
  async function snapshot(
    n: number,
    size: number,
    findings: CoverFinding[],
  ): Promise<Blob> {
    const page = await opened!.doc.getPage(n);
    try {
      const { ptW, ptH } = pageSize(page);
      const canvas = await renderPage(page, fitScale(ptW, ptH, size));
      const ctx = canvas.getContext("2d")!;
      for (const { rect: r } of findings) {
        const x = r.x * canvas.width - 3;
        const y = r.y * canvas.height - 3;
        const w = r.w * canvas.width + 6;
        const h = r.h * canvas.height + 6;
        // White under red, so the outline shows on paper and on a dark page.
        ctx.strokeStyle = "#ffffff";
        ctx.lineWidth = 5;
        ctx.strokeRect(x, y, w, h);
        ctx.strokeStyle = "#d3312a";
        ctx.lineWidth = 2.5;
        ctx.strokeRect(x, y, w, h);
      }
      const blob = await canvasToBlob(canvas, "image/jpeg", 0.85);
      releaseCanvas(canvas);
      return blob;
    } finally {
      page.cleanup();
    }
  }

  // ---- Check ----
  async function check() {
    if (busy || !opened || !sourceFile) return;
    busy = true;
    cancelled = false;
    const total = opened.doc.numPages;
    procTitle.textContent = "Checking your PDF";
    procSub.textContent =
      "Comparing the text in the file with what you can see…";
    procMeter.hidden = false;
    cancelRow.hidden = total < 2;
    widgetTitle.textContent = "Checking…";
    showPanel("processing");

    const results: PageResult[] = [];
    let extras: string[] | null = null;
    try {
      for (let n = 1; n <= total; n++) {
        const pct = Math.round(((n - 1) / total) * 100);
        procFill.style.width = `${pct}%`;
        procBar.setAttribute("aria-valuenow", String(pct));
        procPct.textContent = `${pct}%`;
        procCount.textContent = `Page ${n} of ${total}`;
        await raf();
        if (cancelled) break;
        const page = await opened.doc.getPage(n);
        let res: PageCheck;
        try {
          res = await checkPage(page);
        } finally {
          page.cleanup();
        }
        const flagged = results.filter((r) => r.findings.length).length;
        const shot =
          res.findings.length && flagged < MAX_ROWS
            ? await snapshot(n, REPORT_PX, res.findings)
            : null;
        results.push({ ...res, page: n, picture: shot });
        opened.assertComplete();
      }
      if (!cancelled) extras = await otherContents();
    } catch (e) {
      // The name only: an error from the parser can quote the file.
      console.error(
        "[check-redaction] failed",
        e instanceof Error ? e.name : "",
      );
      busy = false;
      // A page can also fail because of what's missing, so ask that first.
      if (e instanceof PartLoadError || isIncomplete()) {
        showNotChecked();
        return;
      }
      showError(
        "We couldn't finish checking that PDF",
        "A page couldn't be read, so there's no result to rely on. Try re-saving the file and checking it again.",
      );
      return;
    }
    busy = false;
    if (cancelled) {
      widgetTitle.textContent = "Ready to check";
      showPanel("options");
      note("Stopped before the end, so there's no result.");
      return;
    }
    show(results, extras);
  }

  /**
   * What else is in the file, by kind only. Null when it couldn't be looked
   * at: pdf-lib can't read an encrypted file, and a checker shouldn't report
   * silence as an all-clear. Throws if the code to look with didn't load.
   */
  async function otherContents(): Promise<string[] | null> {
    if (encrypted || !sourceFile) return null;
    const inspect = await loadInspector();
    try {
      const f = await inspect(new Uint8Array(await sourceFile.arrayBuffer()));
      const out: string[] = [];
      if (f.updates)
        out.push(
          `${f.updates === 1 ? "an earlier saved version" : `${f.updates} earlier saved versions`}, which can still hold whatever was removed later`,
        );
      const props = propertyKinds(f.props);
      if (props.length) out.push(`document properties (${listOf(props)})`);
      if (f.comments.count) out.push("names on comments");
      if (f.attachments.length) out.push("attached files");
      return out;
    } catch {
      return null;
    }
  }

  function show(results: PageResult[], extras: string[] | null) {
    const flagged = results.filter((r) => r.findings.length);
    const leaks = flagged.filter((r) => r.findings.some((f) => isLeak(f.kind)));
    const pages = results.length;
    const checked = `${plural(pages, "page")} checked.`;

    if (leaks.length) {
      report.dataset.verdict = "leak";
      title.textContent = `This PDF isn't safely redacted`;
      sub.textContent = `Something is still under a box on ${onPages(leaks.map((r) => r.page))}. ${checked}`;
    } else if (flagged.length) {
      report.dataset.verdict = "look";
      title.textContent = "Nothing under a box, but some text is hidden";
      sub.textContent = `Look at ${onPages(flagged.map((r) => r.page))} before you send it. ${checked}`;
    } else {
      report.dataset.verdict = "clear";
      title.textContent = "We didn't find anything under a box";
      const noText = results.every((r) => !r.hasText);
      sub.textContent =
        (noText
          ? "The pages hold no text at all, which is what you'd expect from a scan or from a redaction that rebuilds each page as a picture. "
          : "") +
        `${checked} This can't judge whether everything that should be covered is, so read through the pages too.`;
    }

    const order: CoverKind[] = [
      "text",
      "field",
      "unapplied",
      "image",
      "unseen",
    ];
    const shown = flagged.slice(0, MAX_ROWS);
    rows.replaceChildren(
      ...shown.map((r) => {
        const li = document.createElement("li");
        if (r.picture)
          li.appendChild(
            picture(
              r.picture,
              `Page ${r.page}, with the places found outlined`,
            ),
          );
        const body = document.createElement("div");
        const head = document.createElement("div");
        head.className = "cr-page";
        head.textContent = `Page ${r.page}`;
        body.appendChild(head);
        for (const k of order) {
          const n = r.findings.filter((f) => f.kind === k).length;
          if (!n) continue;
          const p = document.createElement("p");
          p.dataset.kind = k;
          p.textContent = describe(k, n);
          body.appendChild(p);
        }
        li.appendChild(body);
        return li;
      }),
    );
    const rest = flagged.slice(MAX_ROWS).map((r) => r.page);
    more.hidden = !rest.length;
    more.textContent = rest.length ? `Also flagged: ${onPages(rest)}.` : "";

    also.hidden = extras !== null && !extras.length;
    alsoText.textContent =
      extras === null
        ? "We couldn't look for document properties, comments or earlier saved versions in this file."
        : `This file carries ${listOf(extras)}.`;

    fixLink.hidden = !leaks.length;
    widgetTitle.textContent = "Result";
    showPanel("done");
    title.focus({ preventScroll: true });
  }

  // ---- Reset ----
  async function release() {
    const old = opened;
    opened = null;
    encrypted = false;
    for (const u of urls) URL.revokeObjectURL(u);
    urls = [];
    await old?.close().catch(() => {});
  }

  function reset() {
    void release();
    sourceFile = null;
    fileThumb.replaceChildren();
    rows.replaceChildren();
    note(null);
    widgetTitle.textContent = initialTitle;
    showPanel("drop");
    browseBtn.focus({ preventScroll: true });
  }

  function showError(heading: string, message: string) {
    void release();
    errTitle.textContent = heading;
    errMessage.textContent = message;
    widgetTitle.textContent = "Something went wrong";
    showPanel("error");
    errTitle.focus({ preventScroll: true });
  }

  // ---- Wiring ----
  applyBtn.addEventListener("click", () => void check());
  cancelBtn.addEventListener("click", () => {
    cancelled = true;
  });
  q('[data-el="another-btn"]').addEventListener("click", reset);
  root
    .querySelectorAll('[data-el="try-another-btn"]')
    .forEach((b) => b.addEventListener("click", reset));
  q('[data-el="pw-cancel"]').addEventListener("click", reset);
  pwForm.addEventListener("submit", (e) => {
    e.preventDefault();
    if (pwInput.value) void open(pwInput.value);
  });

  createDropzone({
    dropzone: q('[data-el="dropzone"]'),
    fileInput: q<HTMLInputElement>('[data-el="file-input"]'),
    browseBtn,
    dzTitle: q('[data-el="dz-title"]'),
    idleLabel: "Drag & drop your PDF",
    dropLabel: "Drop to open your PDF",
    onFiles: (files) => void acceptFile(files[0]),
  });
}
