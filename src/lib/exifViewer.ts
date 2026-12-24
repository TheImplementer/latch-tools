// Controller for /exif-viewer/. Markup: src/components/PhotoInspector.astro.
//
// Everything shown here comes out of a file someone else may have made, so it
// is only ever written with textContent.
import { createDropzone } from "./dropzone";
import { showName } from "./fileName";
import { LOAD_FAILED_MESSAGE, LOAD_FAILED_TITLE, PartLoadError, loadPart } from "./loadPart";
import { attachThumb } from "./thumbs";
import type { GroupId, MetaField, PhotoKind, PhotoMetadata } from "./photoMetadata";

const MAX_MB = 100;
const ACCEPTED = /\.(jpe?g|jfif|png|webp|hei[cf]|avif|tiff?)$/i;
const ACCEPTED_TYPE = /^image\/(jpeg|png|webp|hei[cf]|avif|tiff)$/;

type Panel = "drop" | "selected" | "working" | "done" | "error";

/** Where to go to get rid of it. /remove-exif/ opens three of the formats. */
const REMOVE: Record<PhotoKind, [before: string, link: string, href: string, after: string] | null> = {
  jpeg: ["Sharing this photo? ", "Remove the metadata", "/remove-exif/", " first."],
  png: ["Sharing this photo? ", "Remove the metadata", "/remove-exif/", " first."],
  webp: ["Sharing this photo? ", "Remove the metadata", "/remove-exif/", " first."],
  heic: ["Sharing this photo? ", "Convert it to JPG", "/heic-to-jpg/", ". The new copy won't carry the metadata."],
  avif: ["Sharing this photo? ", "Convert it to JPG", "/avif-to-jpg/", ". The new copy won't carry the metadata."],
  tiff: null,
};

export function initExifViewer(root: HTMLElement): void {
  const el = <T extends HTMLElement = HTMLElement>(name: string) =>
    root.querySelector(`[data-el="${name}"]`) as T;
  const panels = Array.from(root.querySelectorAll<HTMLElement>("[data-panel]"));

  let file: File | null = null;
  let meta: PhotoMetadata | null = null;
  let previewUrl = "";
  // Bumped on every reset, so a slow read can't fill in over a newer photo.
  let run = 0;

  const show = (name: Panel, heading: string) => {
    for (const p of panels) p.hidden = p.dataset.panel !== name;
    el("heading").textContent = heading;
  };

  const reset = () => {
    run++;
    file = null;
    meta = null;
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    previewUrl = "";
    el("groups").replaceChildren();
  };
  const startOver = () => {
    reset();
    show("drop", "Open a photo");
    el("browse-btn").focus();
  };

  const fail = (title: string, message: string, code: string) => {
    el("err-title").textContent = title;
    el("err-message").textContent = message;
    el("err-code").textContent = code;
    show("error", "Something went wrong");
    el("err-title").focus();
  };

  createDropzone({
    dropzone: el("dropzone"),
    fileInput: el<HTMLInputElement>("file-input"),
    browseBtn: el("browse-btn"),
    dzTitle: el("dz-title"),
    idleLabel: "Drag & drop a photo",
    dropLabel: "Drop to open your photo",
    onFiles(files) {
      reset();
      const f = files[0];
      if (!ACCEPTED.test(f.name) && !ACCEPTED_TYPE.test(f.type)) {
        fail(
          "We can't open that kind of file",
          "Choose a JPEG, PNG, WebP, HEIC, AVIF or TIFF photo.",
          "UNSUPPORTED_FILE_TYPE",
        );
        return;
      }
      if (f.size > MAX_MB * 1024 * 1024) {
        fail("That file is too large", `Photos can be up to ${MAX_MB} MB.`, "FILE_TOO_LARGE");
        return;
      }
      file = f;
      const tile = el("thumb");
      tile.textContent = f.name.includes(".") ? f.name.split(".").pop()!.toUpperCase() : "IMG";
      attachThumb(tile, f);
      showName(el("file-name"), f.name);
      el("file-size").textContent =
        formatBytes(f.size) + (files.length > 1 ? " · only the first photo was opened" : "");
      show("selected", "Photo ready");
      el("show-btn").focus();
    },
  });

  el("show-btn").addEventListener("click", async () => {
    if (!file) return;
    const mine = ++run;
    const current = file;
    el("working-name").textContent = current.name;
    show("working", "Reading…");
    try {
      const lib = await loadPart(() => import("./photoMetadata"));
      const result = await lib.readPhotoMetadata(current);
      if (mine !== run) return;
      if (!result) {
        fail(
          "We can't open that kind of file",
          "Its name says it's a photo, but the contents aren't in a format this page can read.",
          "UNRECOGNISED_CONTENT",
        );
        return;
      }
      if (result.status === "unreadable") {
        fail(
          "We couldn't read this photo",
          "It looks damaged or incomplete, so we can't tell whether it holds any metadata. Try the original copy if you have it.",
          "UNREADABLE_FILE",
        );
        return;
      }
      meta = result;
      render(result, current.name, lib);
      show("done", "Photo details");
      el("title").focus();
    } catch (e) {
      if (mine !== run) return;
      if (e instanceof PartLoadError) fail(LOAD_FAILED_TITLE, LOAD_FAILED_MESSAGE, "LOAD_FAILED");
      else
        fail(
          "We couldn't read this photo",
          "Your browser couldn't open the file. It may have been moved or changed since you chose it, so try choosing it again.",
          "READ_FAILED",
        );
    }
  });

  function render(m: PhotoMetadata, name: string, lib: typeof import("./photoMetadata")) {
    const details = m.fields.filter((f) => f.group !== "format");
    const says = (label: RegExp) => m.fields.some((f) => f.group === "location" && label.test(f.label));
    const somewhere = !!m.position || says(/position/i);
    const place = says(/^(City|Place|State or region|Country|Area|Location )/);
    const count = details.length + (m.position ? 1 : 0);
    const verdict = somewhere || place ? "location" : m.status;
    el("report").dataset.verdict = verdict;

    el("title").textContent = somewhere
      ? "This photo contains a location"
      : place
        ? "This photo names a place"
        : m.status === "none"
          ? "No metadata found"
          : count
            ? `${count} detail${count === 1 ? "" : "s"} found in this photo`
            : "This photo holds extra data";
    el("sub").textContent = m.position
      ? `Anyone who gets ${name} can see where it was taken.`
      : m.status === "none"
        ? "This file holds the picture and nothing else. It may have had metadata once: many websites and apps remove it."
        : name;

    el("position").hidden = !m.position;
    if (m.position) {
      const p = lib.formatPosition(m.position);
      el("coords").textContent = p.decimal;
      el("dms").textContent = p.degrees;
      el("copy-btn").textContent = "Copy";
    }

    el("preview").hidden = !m.thumbnail;
    if (m.thumbnail) {
      previewUrl = URL.createObjectURL(new Blob([m.thumbnail as BlobPart], { type: "image/jpeg" }));
      el<HTMLImageElement>("preview-img").src = previewUrl;
    }

    const groups = el("groups");
    groups.replaceChildren();
    for (const id of Object.keys(lib.GROUP_TITLES) as GroupId[]) {
      const fields = m.fields.filter((f) => f.group === id);
      if (fields.length) groups.append(groupEl(id, lib.GROUP_TITLES[id], fields));
    }

    const notes: string[] = [];
    if (m.notDecoded.length) {
      notes.push(`Also in this file, but not something this page can decode: ${m.notDecoded.join("; ")}.`);
    }
    if (m.partial) notes.push("Part of the file couldn't be read, so this list may be incomplete.");
    el("note").hidden = !notes.length;
    el("note").textContent = notes.join(" ");

    el("download-btn").hidden = m.status === "none" && !m.fields.length;

    const remove = REMOVE[m.kind];
    el("remove").hidden = m.status === "none" || !remove;
    if (remove) {
      const a = document.createElement("a");
      a.href = remove[2];
      a.textContent = remove[1];
      el("remove").replaceChildren(remove[0], a, remove[3]);
    }
  }

  function groupEl(id: GroupId, title: string, fields: MetaField[]): HTMLElement {
    const dl = document.createElement("dl");
    for (const f of fields) {
      const row = document.createElement("div");
      const dt = document.createElement("dt");
      const dd = document.createElement("dd");
      dt.textContent = f.label;
      dd.textContent = f.value;
      row.append(dt, dd);
      dl.append(row);
    }
    // The long tail starts closed, so it can't bury what matters.
    if (id === "settings" || id === "other" || id === "format") {
      const box = document.createElement("details");
      const summary = document.createElement("summary");
      summary.textContent = `${title} (${fields.length})`;
      box.append(summary, dl);
      return box;
    }
    const box = document.createElement("section");
    const h = document.createElement("h3");
    h.textContent = title;
    box.append(h, dl);
    return box;
  }

  el("copy-btn").addEventListener("click", async () => {
    const btn = el("copy-btn");
    try {
      await navigator.clipboard.writeText(el("coords").textContent ?? "");
      btn.textContent = "Copied";
    } catch {
      // Clipboard blocked: select the text so Ctrl+C or a long press works.
      getSelection()?.selectAllChildren(el("coords"));
      btn.textContent = "Selected";
    }
  });

  el("download-btn").addEventListener("click", async () => {
    if (!file || !meta) return;
    const { metadataAsText } = await import("./photoMetadata");
    const url = URL.createObjectURL(
      new Blob([metadataAsText(file.name, meta)], { type: "text/plain;charset=utf-8" }),
    );
    const a = document.createElement("a");
    a.href = url;
    a.download = `${file.name.replace(/\.[^.]+$/, "")}-metadata.txt`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  });

  for (const name of ["clear-btn", "another-btn", "retry-btn"]) {
    el(name).addEventListener("click", startOver);
  }

  root.dataset.ready = "true";
}

function formatBytes(b: number): string {
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / (1024 * 1024)).toFixed(1)} MB`;
}
