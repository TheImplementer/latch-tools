// -----------------------------------------------------------------------
// /extract-images-from-pdf/: list the images in a PDF, then save them.
//
// Flow: open with pdf.js (password prompt, page-1 thumbnail, restrictions),
// unlock with qpdf if the file is encrypted, and look through the pages with
// ./pdfImages, so the count is known before anything is asked for. The button
// turns them into files, and the result is a grid to pick from.
//
// Weight: this controller loads on page ready; pdf.js, pdf-lib, qpdf and jszip
// each arrive only when they are needed.
// -----------------------------------------------------------------------

import { createDropzone } from "./dropzone";
import { showName } from "./fileName";
import { LOAD_FAILED_MESSAGE, LOAD_FAILED_TITLE, PartLoadError, loadPart } from "./loadPart";
import { packing, saveBlob, withProgress, zipFiles, type NamedBlob } from "./saveFiles";
import {
  PdfOpenError,
  fitScale,
  openPdf,
  pageSize,
  renderPage,
  type OpenedPdf,
} from "./pdf";
import type { ExtractedImage, Found, ImageFormat } from "./pdfImages";
import { canvasToBlob } from "./pdfRaster";
import { plural, raf, releaseCanvas } from "./regions";

type Panel = "drop" | "password" | "options" | "processing" | "done" | "error";

const MAX_SIZE_MB = 100;
const THUMB_PX = 220;
/** pdf.js PermissionFlag.COPY. */
const COPY = 0x10;

function formatBytes(b: number): string {
  if (b < 1024) return b + " B";
  if (b < 1024 * 1024) return (b / 1024).toFixed(1) + " KB";
  return (b / (1024 * 1024)).toFixed(1) + " MB";
}

/** Bullets, rules and slivers. Rarely what anyone came for. */
const isTiny = (i: ExtractedImage) =>
  Math.max(i.width, i.height) <= 32 || Math.min(i.width, i.height) <= 4;

/** "Page 3", "Pages 3 and 7", "Pages 1, 2 and 10 more". */
export function pageLabel(pages: number[]): string {
  if (pages.length === 1) return `Page ${pages[0]}`;
  if (pages.length === 2) return `Pages ${pages[0]} and ${pages[1]}`;
  return `Pages ${pages[0]}, ${pages[1]} and ${pages.length - 2} more`;
}

/** report.pdf → report-page-03-image-2.jpg, so a folder sorts in page order. */
export function imageNames(
  images: { pages: number[]; type: string }[],
  source: string,
  pageCount: number,
): string[] {
  const stem = source.replace(/\.pdf$/i, "") || "document";
  const digits = String(pageCount).length;
  const seen = new Map<number, number>();
  return images.map(({ pages: [page], type }) => {
    const n = (seen.get(page) ?? 0) + 1;
    seen.set(page, n);
    return `${stem}-page-${String(page).padStart(digits, "0")}-image-${n}.${type}`;
  });
}

export function initExtractImagesWidget(root: HTMLElement): void {
  const q = <T extends HTMLElement = HTMLElement>(sel: string) =>
    root.querySelector(sel) as T;
  const el = <T extends HTMLElement = HTMLElement>(name: string) =>
    q<T>(`[data-el="${name}"]`);

  const panels = Object.fromEntries(
    ["drop", "password", "options", "processing", "done", "error"].map((p) => [
      p,
      q(`[data-panel="${p}"]`),
    ]),
  ) as Record<Panel, HTMLElement>;
  const widgetTitle = el("widget-title");
  const fileThumb = el("file-thumb");
  const optionsNote = el("options-note");
  const applyBtn = el<HTMLButtonElement>("apply-btn");
  const procMeter = el("proc-meter");
  const cancelRow = el("cancel-row");
  const pwInput = el<HTMLInputElement>("pw-input");
  const grid = el("img-grid");
  const downloadBtn = el<HTMLButtonElement>("download-btn");
  const downloadLabel = el("img-download-label");
  const saveError = el("img-error");
  const initialTitle = widgetTitle.textContent?.trim() || "Extract images";

  // ---- State ----
  let sourceFile: File | null = null;
  let found: Found | null = null;
  let images: ExtractedImage[] = [];
  let names: string[] = [];
  let ticks: HTMLInputElement[] = [];
  let urls: string[] = [];
  let thumbUrl: string | null = null;
  let cancelled = false;
  let busy = false;
  /** Changes with every new file or reset, so late work can tell it is late. */
  let job = 0;

  function showPanel(name: Panel, title: string) {
    for (const [k, p] of Object.entries(panels)) p.hidden = k !== name;
    widgetTitle.textContent = title;
  }
  function note(text: string | null) {
    optionsNote.textContent = text ?? "";
    optionsNote.hidden = !text;
  }
  function working(title: string, sub: string, meter: boolean) {
    el("proc-title").textContent = title;
    el("proc-sub").textContent = sub;
    procMeter.hidden = cancelRow.hidden = !meter;
  }

  // ---- Opening ----
  async function acceptFile(file: File) {
    if (file.type !== "application/pdf" && !/\.pdf$/i.test(file.name)) {
      showError("That isn't a PDF", "Please choose a PDF file.");
      return;
    }
    if (file.size > MAX_SIZE_MB * 1024 * 1024) {
      showError(
        "That PDF is too large",
        `${file.name} is ${formatBytes(file.size)}. This tool handles files up to ${MAX_SIZE_MB} MB, because the whole document has to fit in your browser's memory.`,
      );
      return;
    }
    sourceFile = file;
    await open();
  }

  async function open(password?: string) {
    if (!sourceFile) return;
    release();
    const mine = job;
    const file = sourceFile;
    working("Opening your PDF", "Reading the file…", false);
    showPanel("processing", "Opening…");
    await raf();

    let opened: OpenedPdf;
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await file.arrayBuffer());
      opened = await openPdf(bytes, password);
    } catch (e) {
      if (mine === job) handleOpenFailure(e);
      return;
    }
    let restricted = false;
    let locked = false;
    let next: Found;
    try {
      const info = (await opened.doc.getMetadata().catch(() => null))?.info as
        | { EncryptFilterName?: string | null }
        | undefined;
      const perms = await opened.doc.getPermissions().catch(() => null);
      restricted = !!perms && !perms.includes(COPY);
      await buildPreview(opened);
      if (info?.EncryptFilterName) {
        locked = true;
        const { decryptPdf } = await loadPart(() => import("./qpdf"));
        bytes = await decryptPdf(bytes, password ?? "");
      }
      el("proc-sub").textContent = "Looking for images…";
      const { findImages } = await loadPart(() => import("./pdfImages"));
      next = await findImages(bytes);
    } catch (e) {
      console.error("[extract-images] could not be read", e);
      if (mine !== job) return;
      if (e instanceof PartLoadError) handleOpenFailure(e);
      else
        showError(
          "We couldn't read that PDF",
          "The file opened, but its contents couldn't be searched for images. It may be damaged, or use a kind of protection this tool can't open.",
        );
      return;
    } finally {
      await opened.close().catch(() => {});
    }
    if (mine !== job) return;
    found = next;

    const n = next.images.length;
    showName(el("file-name"), file.name);
    el("file-sub").textContent =
      `${formatBytes(file.size)} · ${plural(next.pageCount, "page")} · ${plural(n, "image")}${locked ? " · encrypted" : ""}`;
    el("img-format").hidden = !n;
    const warn = el("img-warn");
    warn.hidden = !n || !restricted;
    warn.textContent =
      "Whoever made this PDF switched off copying from it. Only save its images if you're allowed to use them.";
    note(n ? null : nothingFound(next));
    applyBtn.disabled = !n;
    showPanel("options", n ? "Ready to extract" : "No images found");
  }

  function nothingFound(f: Found): string {
    return f.unreadable.length
      ? "We couldn't read the pages of this PDF well enough to find any images. It may be damaged."
      : "There are no images stored in this PDF. If you can see a chart, logo or drawing in it, it's made of lines and shapes instead. A screenshot of the page will get you a picture of it.";
  }

  function handleOpenFailure(e: unknown) {
    if (e instanceof PartLoadError) {
      showError(LOAD_FAILED_TITLE, LOAD_FAILED_MESSAGE);
      return;
    }
    const reason = e instanceof PdfOpenError ? e.reason : "load";
    if (reason === "password" || reason === "wrong-password") {
      el("pw-message").textContent =
        reason === "wrong-password"
          ? "That password didn't work. Check it and try again."
          : "This PDF is password-protected. Enter its password to open it. The password stays in your browser, like the file.";
      pwInput.value = "";
      showPanel("password", "Password needed");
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

  /** Page 1, small, so people can see they opened the right file. */
  async function buildPreview(opened: OpenedPdf) {
    const page = await opened.doc.getPage(1);
    const { ptW, ptH } = pageSize(page);
    const canvas = await renderPage(page, fitScale(ptW, ptH, THUMB_PX, 1));
    const blob = await canvasToBlob(canvas, "image/jpeg", 0.75);
    releaseCanvas(canvas);
    page.cleanup();
    if (thumbUrl) URL.revokeObjectURL(thumbUrl);
    thumbUrl = URL.createObjectURL(blob);
    const img = new Image();
    img.src = thumbUrl;
    img.alt = "";
    fileThumb.replaceChildren(img);
  }

  // ---- Extracting ----
  async function apply() {
    if (busy || !found) return;
    busy = true;
    cancelled = false;
    note(null);
    const mine = job;
    const format = q<HTMLInputElement>('input[name="img-format"]:checked').value as ImageFormat;
    const total = found.images.length;
    const progress = (done: number) => {
      const pct = Math.round((done / total) * 100);
      el("proc-fill").style.width = `${pct}%`;
      el("proc-bar").setAttribute("aria-valuenow", String(pct));
      el("proc-pct").textContent = `${pct}%`;
      el("proc-count").textContent = `${done} of ${total}`;
    };
    working(`Extracting ${plural(total, "image")}`, "Getting each one out of the file", true);
    progress(0);
    showPanel("processing", "Extracting…");
    await raf();
    try {
      const { extractImages } = await loadPart(() => import("./pdfImages"));
      const out = await extractImages(found, {
        format,
        onProgress: progress,
        shouldCancel: () => cancelled || mine !== job,
      });
      if (mine !== job) return;
      if (!out.ok) {
        note("Stopped. Nothing was saved.");
        showPanel("options", "Ready to extract");
      } else if (!out.images.length) {
        note("None of the images in this PDF could be read. They may be damaged.");
        showPanel("options", "Ready to extract");
      } else showImages(out.images, out.failed);
    } catch (e) {
      console.error("[extract-images] failed", e);
      if (mine !== job) return;
      note(
        e instanceof PartLoadError
          ? LOAD_FAILED_MESSAGE
          : "We couldn't finish getting the images out, most likely because the browser ran out of memory. Closing other tabs can help.",
      );
      showPanel("options", "Ready to extract");
    } finally {
      busy = false;
    }
  }

  function showImages(list: ExtractedImage[], failed: number) {
    images = list;
    names = imageNames(list, sourceFile!.name, found!.pageCount);
    const jpgs = list.filter((i) => i.type === "jpg").length;
    const size = list.reduce((sum, i) => sum + i.blob.size, 0);
    const kinds = [jpgs && `${jpgs} JPG`, list.length - jpgs && `${list.length - jpgs} PNG`];
    el("img-title").textContent = `${plural(list.length, "image")} ready`;
    el("img-sub").textContent = `${kinds.filter(Boolean).join(", ")} · ${formatBytes(size)}`;

    const tiny = list.filter(isTiny).length;
    const allTiny = tiny === list.length;
    const reduced = list.filter((i) => i.reduced).length;
    const lines = [
      tiny && !allTiny
        ? `${tiny === 1 ? "One tiny image, such as a bullet or a line, isn't" : `${tiny} tiny images, such as bullets and lines, aren't`} ticked.`
        : "",
      failed ? `${plural(failed, "image")} couldn't be read and ${failed === 1 ? "is" : "are"} missing here.` : "",
      reduced
        ? `${plural(reduced, "image")} ${reduced === 1 ? "is" : "are"} saved smaller than in the PDF, because your browser can't handle ${reduced === 1 ? "its" : "their"} full size.`
        : "",
      found!.unreadable.length
        ? `${pageLabel(found!.unreadable)} couldn't be read, so images there may be missing.`
        : "",
      found!.cutShort
        ? "This PDF has more images than the page can handle, so only the first 2,000 were taken."
        : "",
    ].filter(Boolean);
    const notes = el("img-notes");
    notes.replaceChildren(
      ...lines.map((text) => {
        const li = document.createElement("li");
        li.textContent = text;
        return li;
      }),
    );
    notes.hidden = !lines.length;
    saveError.hidden = true;

    ticks = [];
    grid.replaceChildren(
      ...list.map((image, i) => {
        const where = pageLabel(image.pages);
        const li = document.createElement("li");
        const label = document.createElement("label");
        const tick = document.createElement("input");
        tick.type = "checkbox";
        tick.checked = allTiny || !isTiny(image);
        tick.setAttribute("aria-label", `Image ${i + 1}, ${where.toLowerCase()}, ${image.width} by ${image.height} pixels`);
        tick.addEventListener("change", updateSelection);
        ticks.push(tick);
        const img = new Image();
        img.alt = "";
        img.loading = "lazy";
        img.draggable = false;
        const url = URL.createObjectURL(image.thumb);
        urls.push(url);
        img.src = url;
        const cap = document.createElement("span");
        cap.className = "cap";
        const b = document.createElement("b");
        b.textContent = where;
        cap.append(b, `${image.width} × ${image.height}`, document.createElement("br"), `${image.type.toUpperCase()}, ${formatBytes(image.blob.size)}`);
        label.append(img, tick, cap);
        const one = document.createElement("button");
        one.type = "button";
        one.className = "save";
        one.textContent = "Save this one";
        one.setAttribute("aria-label", `Save image ${i + 1}`);
        one.addEventListener("click", () => save({ name: names[i], blob: image.blob }));
        li.append(label, one);
        return li;
      }),
    );
    updateSelection();
    showPanel("done", "Your images");
    el("img-title").focus({ preventScroll: true });
  }

  // ---- Choosing and saving ----
  const picked = () => images.map((_, i) => i).filter((i) => ticks[i].checked);

  function updateSelection() {
    const p = picked();
    el("img-count").textContent = `${p.length} of ${images.length} selected`;
    downloadBtn.disabled = !p.length;
    downloadLabel.textContent = !p.length
      ? "Select images to download"
      : p.length === 1
        ? `Download ${images[p[0]].type.toUpperCase()}`
        : `Download ${p.length} images · ZIP`;
  }
  function selectAll(on: boolean) {
    for (const t of ticks) t.checked = on;
    updateSelection();
  }

  const say = (message: string) => (el("img-status").textContent = message);
  function save(file: NamedBlob) {
    saveBlob(file);
    say(`Download started: ${file.name}`);
  }

  async function download() {
    const p = picked();
    const files = p.map((i) => ({ name: names[i], blob: images[i].blob }));
    if (files.length === 1) return save(files[0]);
    const mine = job;
    const stem = sourceFile!.name.replace(/\.pdf$/i, "") || "document";
    saveError.hidden = true;
    try {
      const blob = await withProgress(
        downloadBtn,
        { label: downloadLabel, start: packing(0), say, current: () => mine === job },
        (show) => zipFiles(files, (percent) => show(packing(percent))),
      );
      if (blob) save({ name: `${stem}-images.zip`, blob });
    } catch (e) {
      console.error("[extract-images] zip failed", e);
      saveError.textContent =
        e instanceof PartLoadError
          ? `${LOAD_FAILED_MESSAGE} You can still save the images one at a time.`
          : "The ZIP couldn't be made, most likely because there wasn't enough memory. Try selecting fewer images at a time.";
      saveError.hidden = false;
    }
    // Other images may have been ticked meanwhile.
    if (mine === job && !downloadBtn.hasAttribute("aria-disabled")) updateSelection();
  }

  // ---- Reset ----
  function release() {
    job++;
    for (const u of urls) URL.revokeObjectURL(u);
    urls = [];
    found = null;
    images = [];
    ticks = [];
    grid.replaceChildren();
  }
  function reset() {
    release();
    sourceFile = null;
    if (thumbUrl) URL.revokeObjectURL(thumbUrl);
    thumbUrl = null;
    fileThumb.replaceChildren();
    note(null);
    showPanel("drop", initialTitle);
    el("browse-btn").focus({ preventScroll: true });
  }
  function showError(title: string, message: string) {
    release();
    el("err-title").textContent = title;
    el("err-message").textContent = message;
    showPanel("error", "Something went wrong");
    el("err-title").focus({ preventScroll: true });
  }

  // ---- Wiring ----
  createDropzone({
    dropzone: el("dropzone"),
    fileInput: el<HTMLInputElement>("file-input"),
    browseBtn: el("browse-btn"),
    dzTitle: el("dz-title"),
    idleLabel: "Drag & drop your PDF",
    dropLabel: "Drop to open your PDF",
    onFiles: (files) => void acceptFile(files[0]),
  });
  el<HTMLFormElement>("pw-form").addEventListener("submit", (e) => {
    e.preventDefault();
    if (pwInput.value) void open(pwInput.value);
  });
  el("pw-cancel").addEventListener("click", reset);
  applyBtn.addEventListener("click", () => void apply());
  el("cancel").addEventListener("click", () => (cancelled = true));
  el("img-all").addEventListener("click", () => selectAll(true));
  el("img-none").addEventListener("click", () => selectAll(false));
  downloadBtn.addEventListener("click", () => void download());
  el("another-btn").addEventListener("click", reset);
  for (const b of root.querySelectorAll('[data-el="try-another-btn"]'))
    b.addEventListener("click", reset);
}
