// -----------------------------------------------------------------------
// /pdf-metadata-viewer/: show what a PDF says about itself, and let a person
// change the four properties people write (title, author, subject, keywords).
//
// Flow: open with pdf.js (for the password prompt, the page-1 thumbnail and
// the file's restrictions), unlock with qpdf if it is encrypted, read with
// ./pdfProperties, and fill the fields. Looking is the whole job for most
// visits, so nothing is written unless a field is changed and the button
// pressed. An edited copy of an encrypted file is locked exactly as the
// original was, with qpdf --copy-encryption.
//
// ./pdfProperties.edit() reads its own output back and throws unless every
// edit took in both copies of the properties, so the done panel's claims are
// checked claims.
//
// Weight: this controller loads on page ready; pdf.js arrives when a file is
// opened, pdf-lib when it is read, and qpdf (~440 KB) only for an encrypted
// file.
// -----------------------------------------------------------------------

import { createDropzone } from "./dropzone";
import { showName } from "./fileName";
import { LOAD_FAILED_MESSAGE, LOAD_FAILED_TITLE, PartLoadError, loadPart } from "./loadPart";
import {
  PdfOpenError,
  fitScale,
  openPdf,
  pageSize,
  renderPage,
  type OpenedPdf,
} from "./pdf";
import type { Field, Reading } from "./pdfProperties";
import { canvasToBlob } from "./pdfRaster";
import { plural, raf, releaseCanvas } from "./regions";

type Panel = "drop" | "password" | "options" | "processing" | "done" | "error";

const MAX_SIZE_MB = 100;
const MAX_SIZE_BYTES = MAX_SIZE_MB * 1024 * 1024;
const THUMB_PX = 220;
const PREVIEW_PX = 520;
/** pdf.js PermissionFlag.MODIFY_CONTENTS. */
const MODIFY_CONTENTS = 0x08;

const FIELDS: Field[] = ["title", "author", "subject", "keywords"];
const LABELS: Record<Field, string> = {
  title: "Title",
  author: "Author",
  subject: "Subject",
  keywords: "Keywords",
};

function formatBytes(b: number): string {
  if (b < 1024) return b + " B";
  if (b < 1024 * 1024) return (b / 1024).toFixed(1) + " KB";
  return (b / (1024 * 1024)).toFixed(1) + " MB";
}

function quoted(items: string[], max = 3): string {
  const shown = items.slice(0, max).map((s) => `“${s}”`);
  const more = items.length - shown.length;
  return more > 0 ? `${shown.join(", ")} and ${more} more` : shown.join(", ");
}

function sentence(parts: string[]): string {
  return parts.length > 1
    ? parts.slice(0, -1).join(", ") + " and " + parts[parts.length - 1]
    : (parts[0] ?? "");
}

export function initViewMetadataWidget(root: HTMLElement): void {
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
  const dropzone = q('[data-el="dropzone"]');
  const fileInput = q<HTMLInputElement>('[data-el="file-input"]');
  const browseBtn = q('[data-el="browse-btn"]');
  const dzTitle = q('[data-el="dz-title"]');
  const widgetTitle = q('[data-el="widget-title"]');
  const fileThumb = q('[data-el="file-thumb"]');
  const fileName = q('[data-el="file-name"]');
  const fileSub = q('[data-el="file-sub"]');
  const optionsNote = q('[data-el="options-note"]');
  const conflictNote = q('[data-el="pm-conflict"]');
  const factsBlock = q('[data-el="pm-facts-block"]');
  const factsList = q('[data-el="pm-facts"]');
  const extrasBlock = q('[data-el="pm-extras-block"]');
  const extrasList = q('[data-el="pm-extras"]');
  const warn = q('[data-el="pm-warn"]');
  const copyBtn = q<HTMLButtonElement>('[data-el="copy-btn"]');
  const copyLabel = q('[data-el="copy-label"]');
  const applyBtn = q<HTMLButtonElement>('[data-el="apply-btn"]');
  const procTitle = q('[data-el="proc-title"]');
  const procSub = q('[data-el="proc-sub"]');
  const procMeter = q('[data-el="proc-meter"]');
  const cancelRow = q('[data-el="cancel-row"]');
  const pwForm = q<HTMLFormElement>('[data-el="pw-form"]');
  const pwInput = q<HTMLInputElement>('[data-el="pw-input"]');
  const pwMessage = q('[data-el="pw-message"]');
  const pwCancelBtn = q<HTMLButtonElement>('[data-el="pw-cancel"]');
  const donePreview = q('[data-el="done-preview"]');
  const doneTitle = q('[data-el="done-title"]');
  const doneSub = q('[data-el="done-sub"]');
  const downloadBtn = q('[data-el="download-btn"]');
  const anotherBtn = q('[data-el="another-btn"]');
  const errTitle = q('[data-el="err-title"]');
  const errMessage = q('[data-el="err-message"]');
  const startOverBtns = root.querySelectorAll<HTMLButtonElement>(
    '[data-el="try-another-btn"]',
  );
  const input = (f: Field) => q<HTMLInputElement>(`input[data-field="${f}"]`);

  const initialTitle = widgetTitle.textContent?.trim() || "View PDF metadata";
  const copyIdle = copyLabel.textContent ?? "Copy as text";

  // ---- State ----
  let sourceFile: File | null = null;
  /** The file as it arrived. Kept for --copy-encryption. */
  let original: Uint8Array | null = null;
  /** What pdf-lib reads: the original, or its decrypted copy. */
  let plain: Uint8Array | null = null;
  /** Set when the file was encrypted: what opened it ("" for owner-only). */
  let lockPassword: string | null = null;
  /** The file's author switched off changing it. */
  let restricted = false;
  let reading: Reading | null = null;
  let pages = 0;
  let thumbUrl: string | null = null;
  let result: { blob: Blob; name: string } | null = null;
  let doneUrl: string | null = null;
  let busy = false;

  function showPanel(name: Panel) {
    for (const [k, el] of Object.entries(panels)) el.hidden = k !== name;
  }
  function note(text: string | null) {
    optionsNote.textContent = text ?? "";
    optionsNote.hidden = !text;
  }

  /** The fields whose value differs from what the file says. */
  function changes(): Partial<Record<Field, string>> {
    const out: Partial<Record<Field, string>> = {};
    if (!reading) return out;
    for (const f of FIELDS) {
      const now = input(f).value.trim();
      if (now !== reading.properties.fields[f]) out[f] = now;
    }
    return out;
  }

  function syncControls() {
    const changed = changes();
    for (const f of FIELDS)
      input(f).classList.toggle("is-changed", f in changed);
    const dirty = Object.keys(changed).length > 0;
    applyBtn.disabled = busy || !plain || !dirty;
    if (plain && !busy)
      note(
        dirty
          ? null
          : "Nothing is changed or saved while you look. Edit a field above to save a copy with new properties.",
      );
  }

  // ---- Intake ----
  function isPdf(f: File): boolean {
    return f.type === "application/pdf" || /\.pdf$/i.test(f.name);
  }

  async function acceptFile(file: File) {
    if (!isPdf(file)) {
      showError(
        "That isn't a PDF",
        "Please choose a PDF file. For photos, use the photo metadata viewer instead.",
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
    await openAndRead();
  }

  /**
   * Open the stored file, unlock it if needed, and read its properties.
   * `password` only arrives on a retry from the password panel.
   */
  async function openAndRead(password?: string) {
    if (!sourceFile) return;
    procTitle.textContent = "Opening your PDF";
    procSub.textContent = "Reading the file…";
    procMeter.hidden = true;
    cancelRow.hidden = true;
    widgetTitle.textContent = "Opening…";
    showPanel("processing");
    await raf();

    releaseState();
    let opened: OpenedPdf;
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await sourceFile.arrayBuffer());
      opened = await openPdf(bytes, password);
    } catch (e) {
      handleOpenFailure(e);
      return;
    }

    try {
      pages = opened.doc.numPages;
      const info = (await opened.doc.getMetadata().catch(() => null))?.info as
        | { EncryptFilterName?: string | null }
        | undefined;
      const perms = await opened.doc.getPermissions().catch(() => null);
      await buildPreview(opened);

      let readable = bytes;
      if (info?.EncryptFilterName) {
        procSub.textContent = "Unlocking it in your browser…";
        const { decryptPdf } = await loadPart(() => import("./qpdf"));
        readable = await decryptPdf(bytes, password ?? "");
        lockPassword = password ?? "";
        restricted = !!perms && !perms.includes(MODIFY_CONTENTS);
      }
      procSub.textContent = "Reading its properties…";
      const { read } = await loadPart(() => import("./pdfProperties"));
      reading = await read(readable);
      original = bytes;
      plain = readable;
    } catch (e) {
      console.error("[pdf-metadata-viewer] read failed", e);
      if (e instanceof PartLoadError) return handleOpenFailure(e);
      showError(
        "We couldn't read that PDF",
        "The file opened, but its structure couldn't be read to find its properties. It may be damaged, or use a kind of protection this tool can't open.",
      );
      return;
    } finally {
      await opened.close().catch(() => {});
    }

    fillOptions();
    widgetTitle.textContent = "What this PDF says";
    showPanel("options");
  }

  function handleOpenFailure(e: unknown) {
    if (e instanceof PartLoadError) {
      showError(LOAD_FAILED_TITLE, LOAD_FAILED_MESSAGE);
      return;
    }
    const reason = e instanceof PdfOpenError ? e.reason : "load";
    if (reason === "password" || reason === "wrong-password") {
      // Needing a password is an ordinary state of an ordinary file, not an
      // error, and the error panel's only exit throws the file away.
      pwMessage.textContent =
        reason === "wrong-password"
          ? "That password didn't work. Check it and try again."
          : "Enter its password to open it. The password stays in your browser, and an edited copy is locked with the same one.";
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

  async function buildPreview(opened: OpenedPdf) {
    const page = await opened.doc.getPage(1);
    try {
      const { ptW, ptH } = pageSize(page);
      const canvas = await renderPage(page, fitScale(ptW, ptH, THUMB_PX, 1));
      const blob = await canvasToBlob(canvas, "image/jpeg", 0.75);
      releaseCanvas(canvas);
      thumbUrl = URL.createObjectURL(blob);
    } catch {
      thumbUrl = null;
    } finally {
      page.cleanup();
    }
    fileThumb.innerHTML = "";
    if (thumbUrl) {
      const img = document.createElement("img");
      img.src = thumbUrl;
      img.alt = "";
      img.decoding = "async";
      fileThumb.appendChild(img);
    }
  }

  // ---- What the file says ----

  /** What else is in the file, one line per kind. Read-only here. */
  function extras(r: Reading): string[] {
    const f = r.findings;
    const out: string[] = [];
    if (f.historyEntries)
      out.push(
        `An edit history with ${plural(f.historyEntries, "recorded step")}.`,
      );
    if (f.updates > 0)
      out.push(
        `${plural(f.updates, "earlier version")} of the document, left inside by the way it was saved. Old titles and deleted text can still be in there.`,
      );
    else if (f.orphans > 0)
      out.push(
        `${plural(f.orphans, "leftover object")} from earlier edits that nothing uses any more.`,
      );
    if (f.comments.authors.length)
      out.push(
        `Names on ${plural(f.comments.count, "comment")}: ${quoted(f.comments.authors)}.`,
      );
    if (f.photos.withDetails) {
      let s = `${plural(f.photos.withDetails, "photo")} with camera details`;
      if (f.photos.cameras.length)
        s += ` (${f.photos.cameras.slice(0, 2).join(", ")})`;
      if (f.photos.withGps)
        s +=
          f.photos.withGps === f.photos.withDetails
            ? ", including where the photo was taken"
            : `, ${f.photos.withGps} of them with where the photo was taken`;
      out.push(s + ".");
    }
    if (f.attachments.length)
      out.push(
        `${plural(f.attachments.length, "attached file")}: ${quoted(f.attachments)}.`,
      );
    if (f.scripts) out.push(`${plural(f.scripts, "script")}.`);
    if (f.appData.pieceInfo + f.appData.thumbnails + f.appData.objectMetadata)
      out.push("Hidden data left by the app that made it.");
    return out;
  }

  function fillOptions() {
    if (!sourceFile || !reading) return;
    const p = reading.properties;
    showName(fileName, sourceFile.name);
    fileSub.textContent = `${formatBytes(sourceFile.size)} · ${plural(pages, "page")}${lockPassword !== null ? " · encrypted" : ""}`;

    for (const f of FIELDS) input(f).value = p.fields[f];

    conflictNote.hidden = !p.conflicts.length;
    conflictNote.textContent = p.conflicts.length
      ? "This file holds its properties twice, and the two copies disagree: " +
        p.conflicts
          .map(
            (c) =>
              `${LABELS[c.field].toLowerCase()} is “${c.info}” in one and “${c.xmp}” in the other`,
          )
          .join("; ") +
        ". Different apps show different ones. Saving a field here writes it to both."
      : "";

    factsList.replaceChildren();
    for (const fact of p.facts) {
      const dt = document.createElement("dt");
      dt.textContent = fact.label;
      const dd = document.createElement("dd");
      dd.textContent = fact.value;
      factsList.append(dt, dd);
    }
    factsBlock.hidden = !p.facts.length;

    extrasList.replaceChildren();
    for (const line of extras(reading)) {
      const li = document.createElement("li");
      li.textContent = line;
      extrasList.appendChild(li);
    }
    extrasBlock.hidden = !extrasList.childElementCount;

    const warnings: string[] = [];
    if (reading.findings.certSigned)
      warnings.push(
        "This PDF carries a certificate-based digital signature. An edited copy will show that signature as no longer valid.",
      );
    if (restricted)
      warnings.push(
        "Whoever made this PDF switched off editing. You can still save a copy with new properties, and the copy keeps that restriction. Only do so if you're allowed to change the file.",
      );
    warn.textContent = warnings.join(" ");
    warn.hidden = !warnings.length;

    copyLabel.textContent = copyIdle;
    syncControls();
  }

  /** Everything on the panel, as plain text. */
  function report(): string {
    if (!sourceFile || !reading) return "";
    const p = reading.properties;
    const lines = [
      sourceFile.name,
      `${formatBytes(sourceFile.size)}, ${plural(pages, "page")}`,
      "",
    ];
    for (const f of FIELDS)
      lines.push(`${LABELS[f]}: ${p.fields[f] || "(not set)"}`);
    for (const fact of p.facts) lines.push(`${fact.label}: ${fact.value}`);
    for (const c of p.conflicts)
      lines.push(
        `${LABELS[c.field]} in the XMP copy: ${c.xmp} (differs from the one above)`,
      );
    const more = extras(reading);
    if (more.length) lines.push("", "Elsewhere in this file:", ...more);
    return lines.join("\n");
  }

  async function copyReport() {
    const text = report();
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      copyLabel.textContent = "Copied";
    } catch {
      copyLabel.textContent = "Couldn't copy";
    }
    setTimeout(() => (copyLabel.textContent = copyIdle), 2000);
  }

  // ---- Save ----
  async function apply() {
    if (busy || !plain || !original || !sourceFile || !reading) return;
    const edits = changes();
    const names = Object.keys(edits) as Field[];
    if (!names.length) return;
    busy = true;
    syncControls();
    procTitle.textContent = "Saving your changes";
    procSub.textContent = "Writing a new copy…";
    procMeter.hidden = true;
    cancelRow.hidden = true;
    widgetTitle.textContent = "Saving…";
    showPanel("processing");
    await raf();

    let out: Uint8Array;
    let lingering: Field[] = [];
    try {
      const { edit } = await loadPart(() => import("./pdfProperties"));
      const res = await edit(plain, edits);
      out = res.bytes;
      lingering = res.lingering;
      if (lockPassword !== null) {
        procSub.textContent = "Locking it the way it was…";
        const { encryptLike } = await loadPart(() => import("./qpdf"));
        out = await encryptLike(out, original, lockPassword);
        // The locked copy must open with the same password and keep every
        // page, or the user would be handed something nobody can read.
        const check = await openPdf(out, lockPassword || undefined);
        const n = check.doc.numPages;
        await check.close();
        if (n !== pages) throw new Error("locked copy lost pages");
      }
    } catch (e) {
      console.error("[pdf-metadata-viewer] edit failed", e);
      busy = false;
      widgetTitle.textContent = "What this PDF says";
      showPanel("options");
      syncControls();
      note(
        e instanceof PartLoadError
          ? LOAD_FAILED_MESSAGE
          : "We couldn't write an edited copy of this PDF, so nothing was saved. If it keeps happening, the file may be damaged or store its properties in a form this tool can't rewrite.",
      );
      return;
    }

    const stem = sourceFile.name.replace(/\.pdf$/i, "");
    result = {
      blob: new Blob([out as BlobPart], { type: "application/pdf" }),
      name: `${stem}-edited.pdf`,
    };
    busy = false;

    const set = names
      .filter((f) => edits[f])
      .map((f) => LABELS[f].toLowerCase());
    const cleared = names
      .filter((f) => !edits[f])
      .map((f) => LABELS[f].toLowerCase());
    const did: string[] = [];
    if (set.length) did.push(`Changed the ${sentence(set)}.`);
    if (cleared.length) did.push(`Removed the ${sentence(cleared)}.`);
    // Either the checked claim, or the exception to it.
    did.push(
      lingering.length
        ? `The old ${sentence(lingering.map((f) => LABELS[f].toLowerCase()))} still ${lingering.length === 1 ? "appears" : "appear"} elsewhere in this file's metadata, for example in a copyright or credit line, which isn't edited here. The metadata remover clears those too.`
        : "The old values aren't left behind in its metadata.",
    );
    showDone(await previewOf(out), did.join(" "));
  }

  async function previewOf(bytes: Uint8Array): Promise<Blob | null> {
    let out: OpenedPdf | null = null;
    try {
      out = await openPdf(bytes, lockPassword || undefined);
      const page = await out.doc.getPage(1);
      try {
        const { ptW, ptH } = pageSize(page);
        const canvas = await renderPage(page, fitScale(ptW, ptH, PREVIEW_PX));
        const blob = await canvasToBlob(canvas, "image/jpeg", 0.8);
        releaseCanvas(canvas);
        return blob;
      } finally {
        page.cleanup();
      }
    } catch {
      return null;
    } finally {
      await out?.close().catch(() => {});
    }
  }

  function showDone(preview: Blob | null, did: string) {
    if (!result) return;
    if (doneUrl) URL.revokeObjectURL(doneUrl);
    donePreview.innerHTML = "";
    if (preview) {
      doneUrl = URL.createObjectURL(preview);
      const img = document.createElement("img");
      img.src = doneUrl;
      img.alt = "The first page of your edited PDF";
      img.decoding = "async";
      donePreview.appendChild(img);
    }
    doneTitle.textContent = "Done: new properties, pages unchanged";
    const lock =
      lockPassword === null
        ? ""
        : lockPassword
          ? " Locked with the same password and settings as the original."
          : " Its original restrictions are kept.";
    doneSub.textContent =
      `${formatBytes(result.blob.size)} · ${did}${lock}`.trim();
    widgetTitle.textContent = "Ready to download";
    showPanel("done");
    doneTitle.focus({ preventScroll: true });
  }

  function saveBlob(blob: Blob, name: string) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  }

  // ---- Reset ----
  function releaseState() {
    if (thumbUrl) {
      URL.revokeObjectURL(thumbUrl);
      thumbUrl = null;
    }
    original = null;
    plain = null;
    lockPassword = null;
    restricted = false;
    reading = null;
    pages = 0;
  }

  function reset() {
    releaseState();
    sourceFile = null;
    result = null;
    busy = false;
    if (doneUrl) {
      URL.revokeObjectURL(doneUrl);
      doneUrl = null;
    }
    fileThumb.innerHTML = "";
    for (const f of FIELDS) {
      input(f).value = "";
      input(f).classList.remove("is-changed");
    }
    conflictNote.hidden = true;
    factsBlock.hidden = true;
    extrasBlock.hidden = true;
    warn.hidden = true;
    note(null);
    applyBtn.disabled = true;
    widgetTitle.textContent = initialTitle;
    showPanel("drop");
    browseBtn.focus({ preventScroll: true });
  }

  function showError(title: string, message: string) {
    releaseState();
    errTitle.textContent = title;
    errMessage.textContent = message;
    widgetTitle.textContent = "Something went wrong";
    showPanel("error");
    errTitle.focus({ preventScroll: true });
  }

  // ---- Wiring ----
  for (const f of FIELDS) input(f).addEventListener("input", syncControls);
  copyBtn.addEventListener("click", () => void copyReport());
  applyBtn.addEventListener("click", () => void apply());
  downloadBtn.addEventListener("click", () => {
    if (result) saveBlob(result.blob, result.name);
  });
  anotherBtn.addEventListener("click", reset);
  startOverBtns.forEach((b) => b.addEventListener("click", reset));
  pwForm.addEventListener("submit", (e) => {
    e.preventDefault();
    const pw = pwInput.value;
    if (!pw) return;
    void openAndRead(pw);
  });
  pwCancelBtn.addEventListener("click", reset);

  createDropzone({
    dropzone,
    fileInput,
    browseBtn,
    dzTitle,
    idleLabel: "Drag & drop your PDF",
    dropLabel: "Drop to open your PDF",
    onFiles: (files) => void acceptFile(files[0]),
  });

  applyBtn.disabled = true;
}
