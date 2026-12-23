// The controller behind <ConverterWidget>: the queue, progress, results, saving
// and errors for every page that turns one image format into another. A page
// supplies the part that differs, which is how to convert one file.
//
// MOVING A PAGE ONTO IT
//
// 1. Replace the widget's markup, and the #file-input after it, with the
//    component. /jfif-to-jpg/ is the plain example, /heic-to-jpg/ the one with
//    a codec.
//
//      <ConverterWidget
//        label="WebP to JPG converter"  the region's name, as it was
//        from="WebP" to="JPG"
//        extensions={['webp']}          first one is the one messages mention
//        mimeTypes={['image/webp']}
//        outputExtension="jpg"
//        zipName="webp-to-jpg.zip"      as it was
//        quality={{ value: 92 }}        leave out for lossless output; min, max,
//                                       and unit: '' for AVIF and JPEG XL
//        background                     the fill colour for clear areas
//        icon="upload"                  if the page had the arrow, not the camera
//        strings={{ damaged: '…' }}     only the sentences that must differ
//      />
//
//    lang="es" switches every sentence. `reverse` lets a page convert the other
//    way too (/png-to-jpg/). Controls of the page's own go in slot="options",
//    and anything above the file list in slot="preview" (the SVG pages).
//
// 2. Replace the page's script:
//
//      <script>
//        import { startConverter } from '../lib/converter';
//        import { drawFile, encodeCanvas } from '../lib/canvasConvert';
//
//        startConverter({
//          convert: async (file, { quality, background }) =>
//            encodeCanvas(await drawFile(file, background), 'image/jpeg', quality),
//        });
//      </script>
//
//    `quality` is the number on the slider, 0–100. canvasToWebp() wants 0–1.
//
//    A codec goes in `load`, as a literal import() so Vite can split it. It is
//    fetched on the first conversion, never before, and passed to convert():
//
//        load: async () => {
//          const codec = await import('@jsquash/avif/encode');
//          await codec.init();          fetches the WASM here, where a failed
//          return codec.default;        download is reported as one
//        },
//        convert: async (file, { quality }, encode) => …
//
//    For WebP output, load canvasToWebp() the same way:
//        load: async () => (await import('../lib/webpEncode')).canvasToWebp,
//        convert: async (file, { quality }, toWebp) =>
//          toWebp(await drawFile(file), quality / 100),
//
//    Throw an EncodeError when the picture was read but couldn't be written.
//    Anything else convert() throws is reported as a damaged file.
//
//    `onChange` runs whenever the files or the built-in options change.
//
// 3. Delete the page's own .widget-state, .color-wrap, input[type="color"] and
//    .color-preview styles. Keep the FAQ ones.
//
// 4. Add a spec that calls describeConverter() from tests/converter-suite.ts.
//
// The element ids are the ones the pages always had, so existing tests still
// find them. There is one widget to a page.

import type { ConverterStrings, Plural } from "./converterStrings";
import { EncodeError } from "./canvasConvert";
import { createDropzone } from "./dropzone";
import { PartLoadError, loadPart } from "./loadPart";
import { uniqueName } from "./outputNames";
import { saveBlob, zipFiles, type NamedBlob } from "./saveFiles";
import { attachThumb } from "./thumbs";

/** One way of converting. Built by the component, read from data-config. */
export interface Direction {
  from: string;
  to: string;
  /** Lower case, no dot. */
  extensions: string[];
  mimeTypes: string[];
  outputExtension: string;
  strings: ConverterStrings;
}

export interface ConverterConfig {
  main: Direction;
  reverse?: Direction;
  maxFiles: number;
  maxMB: number;
  zipName: string;
  qualityUnit: string;
  /** Say "high quality" and so on beside the number. */
  qualityWords: boolean;
}

export interface ConvertOptions {
  /** The number on the slider. 0 on a page without one. */
  quality: number;
  /** CSS colour for clear areas. Undefined on a page without the control. */
  background: string | undefined;
  /** True when a two-way page is converting the other way. */
  reversed: boolean;
}

export interface ConverterSetup<Codec = undefined> {
  load?(): Promise<Codec>;
  convert(file: File, options: ConvertOptions, codec: Codec): Promise<Blob>;
  onChange?(files: File[], options: ConvertOptions): void;
}

type Reason = "Type" | "Size" | "Duplicate" | "Limit" | "Mixed";
type Panel = "drop" | "selected" | "processing" | "done" | "error";
type Result = NamedBlob & { originalSize: number };

/** Names listed for one reason before "and 7 more". */
const NAMES_SHOWN = 5;
/** Longer names keep this many characters at the end when they're cut. */
const NAME_TAIL = 12;

/** Endings to replace rather than keep: photo.jpg must not become photo.jpg.jpg. */
const IMAGE_NAME =
  /\.(jpe?g|jpe|jfif|jif|png|webp|avif|hei[cf]|jxl|svg|gif|bmp|tiff?)$/i;

const extensionOf = (name: string) =>
  /\.([^.]+)$/.exec(name)?.[1].toLowerCase() ?? "";

const outputName = (name: string, extension: string) =>
  `${name.replace(IMAGE_NAME, "") || "image"}.${extension}`;

function formatBytes(b: number): string {
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / (1024 * 1024)).toFixed(1)} MB`;
}

/** One pass, so braces inside a filename are left alone. */
const fill = (text: string, values: Record<string, string | number> = {}) =>
  text.replace(/\{(\w+)\}/g, (all, key) => String(values[key] ?? all));

const count = (
  text: Plural,
  n: number,
  values: Record<string, string | number> = {},
) => fill(n === 1 ? text.one : text.other, { n, ...values });

/** Undefined when it didn't shrink. */
function percentSmaller(before: number, after: number): number | undefined {
  const percent = before > 0 ? Math.round((1 - after / before) * 100) : 0;
  return percent > 0 ? percent : undefined;
}

export function startConverter<Codec = undefined>(
  setup: ConverterSetup<Codec>,
): void {
  const widget = document.getElementById("widget")!;
  const el = <T extends HTMLElement = HTMLElement>(id: string) =>
    widget.querySelector<T>(`#${id}`)!;
  const maybe = <T extends HTMLElement = HTMLElement>(id: string) =>
    widget.querySelector<T>(`#${id}`);
  const config = JSON.parse(widget.dataset.config!) as ConverterConfig;

  let direction = config.main;
  let files: File[] = [];
  let results: Result[] = [];
  /** Goes up whenever the work in hand is dropped, so late answers are ignored. */
  let session = 0;
  let packing = false;

  const text = () => direction.strings;

  // ---- Panels ----------------------------------------------------------------

  /** Show one panel and move focus to where its reader should start. */
  function show(panel: Panel, heading: string, focus?: HTMLElement) {
    for (const p of ["drop", "selected", "processing", "done", "error"])
      el(`state-${p}`).hidden = p !== panel;
    el("widget-title").textContent = heading;
    focus?.focus();
  }

  /** Read out by screen readers. Focus covers the rest, so this stays short. */
  const say = (message: string) => {
    el("widget-status").textContent = message;
  };

  function setDirection(next: Direction) {
    direction = next;
    el("pill-from").textContent = next.from;
    el("pill-to").textContent = next.to;
    const options = maybe("widget-options");
    if (options) options.hidden = next !== config.main;
  }

  function reset() {
    session++;
    files = [];
    results = [];
    packing = false;
    el("filelist").replaceChildren();
    el("results-list").replaceChildren();
    setDirection(config.main);
    say("");
    show("drop", text().start, el("browse-btn"));
    changed();
  }

  // ---- Options ---------------------------------------------------------------

  const slider = maybe<HTMLInputElement>("quality-slider");
  const colour = maybe<HTMLInputElement>("bg-color");

  const options = (): ConvertOptions => ({
    quality: Number(slider?.value ?? 0),
    background: colour?.value,
    reversed: direction !== config.main,
  });
  const changed = () => setup.onChange?.([...files], options());

  function syncQuality() {
    if (!slider) return;
    const value = Number(slider.value);
    const s = config.main.strings;
    const word =
      value >= 85
        ? s.qualityHigh
        : value >= 70
          ? s.qualityGood
          : s.qualitySmall;
    const shown = `${value}${config.qualityUnit}`;
    const label = config.qualityWords ? `${shown} · ${word}` : shown;
    el("quality-val").textContent = label;
    slider.setAttribute("aria-valuetext", label);
  }
  slider?.addEventListener("input", () => {
    syncQuality();
    changed();
  });

  function syncColour() {
    if (colour) el("color-preview").style.background = colour.value;
  }
  colour?.addEventListener("input", () => {
    syncColour();
    changed();
  });

  // ---- Rows ------------------------------------------------------------------

  /**
   * A copy of one of the component's <template> rows. Names go in as text, in
   * two parts, so that cutting a long one never hides the end that tells
   * IMG_0012 from IMG_0013.
   */
  function row(template: string, name: string, size: string): HTMLElement {
    const copy = el<HTMLTemplateElement>(template).content.cloneNode(
      true,
    ) as DocumentFragment;
    const node = copy.firstElementChild as HTMLElement;
    const letters = [...name];
    const cut = letters.length > NAME_TAIL * 2 ? -NAME_TAIL : letters.length;
    node.querySelector<HTMLElement>(".file-name")!.title = name;
    node.querySelector(".name-start")!.textContent = letters
      .slice(0, cut)
      .join("");
    node.querySelector(".name-end")!.textContent =
      cut < 0 ? letters.slice(cut).join("") : "";
    node.querySelector(".file-size")!.textContent = size;
    return node;
  }

  // ---- Choosing files --------------------------------------------------------

  function directionFor(file: File): Direction | undefined {
    const ways = [config.main, config.reverse].filter((d) => d !== undefined);
    const extension = extensionOf(file.name);
    return (
      ways.find((d) => d.extensions.includes(extension)) ??
      ways.find((d) => d.mimeTypes.includes(file.type))
    );
  }

  function addFiles(chosen: File[]) {
    files = [];
    const left = new Map<Reason, string[]>();
    const seen = new Set<string>();
    let first: Direction | undefined;

    for (const file of chosen) {
      const way = directionFor(file);
      // Two folders can hold different files with one name. Only the same name,
      // size and date together count as the same file.
      const identity = JSON.stringify([
        file.name,
        file.size,
        file.lastModified,
      ]);
      let reason: Reason | undefined;
      if (!way) reason = "Type";
      else if (file.size > config.maxMB * 1024 * 1024) reason = "Size";
      else if (seen.has(identity)) reason = "Duplicate";
      else if (first && way !== first) reason = "Mixed";
      else if (files.length === config.maxFiles) reason = "Limit";

      if (reason) left.set(reason, [...(left.get(reason) ?? []), file.name]);
      else {
        first ??= way;
        seen.add(identity);
        files.push(file);
      }
    }

    setDirection(first ?? config.main);
    if (!files.length) refuse(chosen, left);
    else {
      showSelected();
      say(showLeftOut(el("left-out"), left, chosen.length));
    }
    changed();
  }

  /** List what was left out and why. Returns the same thing as a sentence. */
  function showLeftOut(
    box: HTMLElement,
    left: Map<Reason, string[]>,
    total: number,
  ): string {
    const n = [...left.values()].flat().length;
    box.hidden = !n;
    if (!n) return "";
    const heading = document.createElement("p");
    heading.textContent = `${count(text().leftOut, n, { total })}.`;
    const reasons = [...left].map(([reason, names]) => {
      const shown = names.slice(0, NAMES_SHOWN).join(", ");
      const more = names.length - NAMES_SHOWN;
      const item = document.createElement("li");
      item.textContent =
        `${text()[`reason${reason}`]} (${names.length}): ${shown}` +
        (more > 0 ? ` ${fill(text().andMore, { n: more })}` : "");
      return item;
    });
    const list = document.createElement("ul");
    list.append(...reasons);
    box.replaceChildren(heading, list);
    return [heading, ...reasons].map((e) => e.textContent).join(" ");
  }

  /** Nothing in the selection can be used. */
  function refuse(chosen: File[], left: Map<Reason, string[]>) {
    const s = text();
    const only = left.size === 1 ? [...left.keys()][0] : undefined;
    if (only === "Type")
      fail(s.unsupportedTitle, s.unsupported, "UNSUPPORTED_FILE_TYPE");
    else if (only === "Size")
      fail(
        s.tooLargeTitle,
        count(s.tooLarge, chosen.length, { name: chosen[0].name }),
        "FILE_TOO_LARGE",
      );
    else fail(s.noneUsableTitle, s.noneUsable, "NO_USABLE_FILES");
    if (chosen.length > 1) showLeftOut(el("err-left-out"), left, chosen.length);
  }

  function showSelected() {
    renderFiles();
    show("selected", count(text().ready, files.length), el("widget-title"));
  }

  function renderFiles() {
    const s = text();
    const rows = files.map((file, i) => {
      const node = row("file-row", file.name, formatBytes(file.size));
      const tile = node.querySelector(".file-thumb")!;
      tile.textContent = direction.from;
      attachThumb(tile, file);
      const button = node.querySelector("button")!;
      button.setAttribute("aria-label", fill(s.remove, { name: file.name }));
      button.addEventListener("click", () => removeFile(i));
      return node;
    });
    el("filelist").replaceChildren(...rows);

    const total = files.reduce((sum, f) => sum + f.size, 0);
    el("batch-summary").textContent = count(s.summary, files.length, {
      size: formatBytes(total),
    });
    el("convert-label").textContent = count(s.convert, files.length);
  }

  function removeFile(index: number) {
    files.splice(index, 1);
    if (!files.length) return reset();
    renderFiles();
    const heading = count(text().ready, files.length);
    el("widget-title").textContent = heading;
    say(heading);
    const buttons = el("filelist").querySelectorAll("button");
    buttons[Math.min(index, buttons.length - 1)].focus();
    changed();
  }

  // ---- Converting ------------------------------------------------------------

  /** Set by the first conversion, and kept for the ones after it. */
  let codec: Promise<Codec> | undefined;
  const ready = () =>
    (codec ??= loadPart(async () => (await setup.load?.()) as Codec));

  function progress(percent: number, message: string) {
    el("progress-fill").style.width = `${percent}%`;
    el("proc-pct").textContent = `${percent}%`;
    el("progress-bar").setAttribute("aria-valuenow", String(percent));
    el("proc-status").textContent = message;
    say(message);
  }

  async function convertAll() {
    if (!files.length) return;
    const mine = ++session;
    const s = text();
    const chosen = options();
    const batch = [...files];
    const taken = new Set<string>();
    const finished: Result[] = [];

    show("processing", s.converting, el("proc-title"));
    let current: File | undefined;
    try {
      progress(0, setup.load ? s.preparing : "");
      const tools = await ready();
      for (const [i, file] of batch.entries()) {
        current = file;
        progress(
          Math.round((i / batch.length) * 100),
          fill(s.progress, { i: i + 1, total: batch.length, name: file.name }),
        );
        // Some encoders hold the page's thread. This lets it draw the line
        // above, and take a click on Cancel, in between.
        await new Promise((resolve) => setTimeout(resolve));
        if (mine !== session) return;
        const blob = await setup.convert(file, chosen, tools);
        if (mine !== session) return;
        finished.push({
          name: uniqueName(
            outputName(file.name, direction.outputExtension),
            taken,
          ),
          blob,
          originalSize: file.size,
        });
      }
    } catch (e) {
      if (mine === session) conversionFailed(e, current);
      return;
    }
    results = finished;
    progress(100, "");
    showResults();
  }

  function conversionFailed(error: unknown, file: File | undefined) {
    const s = text();
    if (error instanceof PartLoadError || !file) {
      fail(s.notLoadedTitle, s.notLoaded, "PART_NOT_LOADED");
      el("err-safe").hidden = true;
      el("try-another-btn").hidden = true;
      // Reload, not retry: once an import() has failed, Chrome and Safari give
      // the same failure back until the page is loaded afresh.
      el("reload-btn").hidden = false;
      return;
    }
    const { name } = file;
    const encoding = error instanceof EncodeError;
    files = files.filter((f) => f !== file);
    fail(
      fill(s.failedTitle, { name }),
      fill(encoding ? s.cantSave : s.damaged, { name }) +
        (files.length ? ` ${s.othersFine}` : ""),
      encoding ? "ENCODE_FAILED" : "DECODE_FAILED",
    );
    el("remove-continue-btn").hidden = !files.length;
  }

  // ---- Results and saving ----------------------------------------------------

  function showResults() {
    const s = text();
    const n = results.length;
    const before = results.reduce((sum, r) => sum + r.originalSize, 0);
    const after = results.reduce((sum, r) => sum + r.blob.size, 0);
    const saved = percentSmaller(before, after);

    el("done-title").textContent = count(s.done, n);
    el("done-sub").textContent =
      `${s.savedAs} · ${formatBytes(before)} → ${formatBytes(after)}` +
      (saved ? ` (${fill(s.smaller, { n: saved })})` : "");

    const rows = results.map((r) => {
      const node = row("result-row", r.name, formatBytes(r.blob.size));
      const percent = percentSmaller(r.originalSize, r.blob.size);
      if (percent)
        node.querySelector(".file-saving")!.textContent =
          ` · ${fill(s.smaller, { n: percent })}`;
      const tile = node.querySelector(".file-thumb")!;
      tile.textContent = direction.to;
      attachThumb(tile, r.blob);
      const button = node.querySelector("button")!;
      button.hidden = n === 1;
      button.setAttribute("aria-label", fill(s.saveName, { name: r.name }));
      button.addEventListener("click", () => {
        saveBlob(r);
        note(fill(s.downloadStarted, { name: r.name }));
      });
      return node;
    });
    el("results-list").replaceChildren(...rows);
    el("download-all-label").textContent = count(s.download, n);
    note("");
    show("done", s.saveHeading, el("done-title"));
  }

  function note(message: string, failed = false) {
    const box = el("save-note");
    box.hidden = !message;
    box.textContent = message;
    box.classList.toggle("is-error", failed);
    say(message);
  }

  async function downloadAll() {
    if (packing) return;
    const s = text();
    if (results.length === 1) {
      saveBlob(results[0]);
      note(fill(s.downloadStarted, { name: results[0].name }));
      return;
    }
    const mine = session;
    const button = el("download-all-btn");
    const label = el("download-all-label");
    const show = (percent: number) => {
      if (mine === session) label.textContent = fill(s.packing, { n: percent });
    };
    packing = true;
    // Not `disabled`, which would drop keyboard focus on the floor.
    button.setAttribute("aria-disabled", "true");
    show(0);
    note("");
    say(fill(s.packing, { n: 0 }));
    try {
      const blob = await zipFiles(results, show);
      if (mine !== session) return;
      saveBlob({ name: config.zipName, blob });
      note(fill(s.downloadStarted, { name: config.zipName }));
    } catch (e) {
      if (mine !== session) return;
      note(e instanceof PartLoadError ? s.zipNotLoaded : s.zipFailed, true);
    } finally {
      button.removeAttribute("aria-disabled");
      if (mine === session) {
        packing = false;
        label.textContent = count(s.download, results.length);
      }
    }
  }

  // ---- Errors ----------------------------------------------------------------

  function fail(title: string, message: string, code: string) {
    el("err-title").textContent = title;
    el("err-message").textContent = message;
    el("err-code").textContent = code;
    el("err-left-out").hidden = true;
    el("err-safe").hidden = false;
    el("remove-continue-btn").hidden = true;
    el("try-another-btn").hidden = false;
    el("reload-btn").hidden = true;
    say("");
    show("error", text().errorHeading, el("err-title"));
  }

  /**
   * A plain reload isn't enough in Safari's engine: it remembers that the
   * <link rel="modulepreload"> Vite adds for a chunk failed, and fails the
   * import() again without asking the network. Fetching those files past the
   * cache clears that. Still offline, it stays here instead of swapping the
   * page for the browser's own error.
   */
  async function reloadPage() {
    const links = document.querySelectorAll<HTMLLinkElement>(
      'link[rel="modulepreload"]',
    );
    const urls = [location.pathname, ...[...links].map((l) => l.href)];
    try {
      await Promise.all(
        urls.map(async (url) => {
          const response = await fetch(url, { cache: "reload" });
          await response.arrayBuffer();
        }),
      );
    } catch {
      say(text().notLoaded);
      return;
    }
    location.reload();
  }

  // ---- Wiring ----------------------------------------------------------------

  createDropzone({
    dropzone: el("dropzone"),
    fileInput: el<HTMLInputElement>("file-input"),
    browseBtn: el("browse-btn"),
    dzTitle: el("dz-title"),
    idleLabel: config.main.strings.dropIdle,
    dropLabel: config.main.strings.dropOver,
    onFiles: addFiles,
  });
  el("convert-btn").addEventListener("click", () => void convertAll());
  el("reload-btn").addEventListener("click", () => void reloadPage());
  el("download-all-btn").addEventListener("click", () => void downloadAll());
  el("cancel-btn").addEventListener("click", reset);
  el("convert-another-btn").addEventListener("click", reset);
  el("try-another-btn").addEventListener("click", reset);
  el("remove-continue-btn").addEventListener("click", () => {
    el("left-out").hidden = true;
    showSelected();
    changed();
  });

  // A reload can bring back the last slider and colour without an input event.
  syncQuality();
  syncColour();
  widget.dataset.ready = "true";
}
