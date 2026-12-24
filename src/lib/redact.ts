// -----------------------------------------------------------------------
// Image redaction — the file queue, the export, and the copy. The drag-a-box
// interaction and the effect maths live in ./regions, shared with the PDF
// tool; this module owns everything that is specific to "N image files in, N
// image files out".
//
// The user drops one or more images, drags rectangles over the areas to hide,
// and picks an effect (blur, pixelate or blackout) + strength. The effect is rendered
// live on a stage canvas at preview resolution, then re-applied at each
// image's FULL resolution on export so the obscured pixels are baked in
// irreversibly — there is no overlay to peel off. Everything runs on the
// Canvas API; no library (bar a lazy JSZip for multi-file download), no upload.
//
// Coordinates are stored normalised (0–1, relative to the image) so the same
// region maps cleanly onto both the scaled preview and the full-res export,
// independent of device-pixel-ratio or display size — and so a set of boxes
// can be copied across a batch of similarly-framed photos ("apply to all").
//
// Memory: we never hold N full-resolution images. Each item keeps only a tiny
// thumbnail plus its regions; the stage canvas exists for the active item
// alone, and export decodes one file at a time and releases it straight after.
// -----------------------------------------------------------------------

// Type-only: erased at build, so this does NOT create a static edge to the
// detector. src/lib/detect.ts must only ever be reached via `await import()`
// from inside the click handler, or ONNX Runtime lands in the eager bundle.
import type { DetectKind, Detection } from "./detect";
import { createDropzone } from "./dropzone";
import { uniqueName } from "./outputNames";
import { packing, saveBlob, withProgress, zipFiles, type NamedBlob } from "./saveFiles";

import { createEditorTools, toolOf } from "./editorTools";
import { createPageStrip } from "./pageStrip";
import { createHistory } from "./regionHistory";
import {
  ACTION_LABEL,
  bakeRegions,
  clamp,
  copyRegions,
  createRegionEditor,
  EFFECT_SUFFIX,
  EFFECT_VERB,
  isGradual,
  isTouch,
  listNumbers,
  makeCanvas,
  MAX_STAGE,
  MIN_REGION,
  plural,
  raf,
  releaseCanvas,
  reveal,
  setFocus,
  THUMB,
  type Effect,
  type Rect,
} from "./regions";

export type { Effect };

/** One queued image. Deliberately holds no full-res pixels — see header note. */
interface Item {
  file: File;
  iw: number;
  ih: number;
  thumbUrl: string;
  regions: Rect[];
}

interface Result {
  name: string;
  blob: Blob;
  areas: number;
}

type Panel = "drop" | "editor" | "processing" | "done" | "error";

const MAX_SIZE_MB = 50;
const MAX_SIZE_BYTES = MAX_SIZE_MB * 1024 * 1024;
const MAX_FILES = 30;

export function initRedactWidget(root: HTMLElement): void {
  const q = <T extends HTMLElement = HTMLElement>(sel: string) =>
    root.querySelector(sel) as T;
  const de = root.dataset.defaultEffect;
  const defaultEffect: Effect =
    de === "pixelate" ? "pixelate" : de === "blackout" ? "blackout" : "blur";

  // Auto-detection is opt-in per page. `null` everywhere it isn't configured,
  // in which case no button exists and none of the detect code path runs.
  const dk = root.dataset.detect;
  const detectKind: DetectKind | null =
    dk === "face" || dk === "plate" ? dk : null;
  const detectNoun = root.dataset.detectNoun ?? "faces";
  const detectOne = detectNoun.replace(/s$/, "");

  // ---- Elements ----
  const panels: Record<Panel, HTMLElement> = {
    drop: q('[data-panel="drop"]'),
    editor: q('[data-panel="editor"]'),
    processing: q('[data-panel="processing"]'),
    done: q('[data-panel="done"]'),
    error: q('[data-panel="error"]'),
  };
  const dropzone = q('[data-el="dropzone"]');
  const fileInput = q<HTMLInputElement>('[data-el="file-input"]');
  const browseBtn = q('[data-el="browse-btn"]');
  const dzTitle = q('[data-el="dz-title"]');
  const stage = q<HTMLCanvasElement>('[data-el="stage"]');
  // Hidden while the effect is blackout, which ignores strength.
  const strengthInput = root.querySelector<HTMLInputElement>(
    '[data-el="strength"]',
  );
  const strengthRow = root.querySelector<HTMLElement>(
    '[data-el="strength-row"]',
  );
  const effectNote = q('[data-el="effect-note"]');
  const effectSeg = root.querySelector<HTMLElement>('[data-el="effect-seg"]');
  const pillTo = root.querySelector<HTMLElement>('[data-el="pill-to"]');
  // Optional like strengthInput — q() would hand back a null typed as
  // HTMLElement on the pages that don't render these.
  const detectBtn = root.querySelector<HTMLButtonElement>(
    '[data-el="detect-btn"]',
  );
  const detectSpin = root.querySelector<HTMLElement>('[data-el="detect-spin"]');
  const detectLabelEl = root.querySelector<HTMLElement>(
    '[data-el="detect-label"]',
  );
  // Shared with the PDF tool's export cancel — same row, same markup, so the
  // hooks aren't detector-specific.
  const detectCancelBtn =
    root.querySelector<HTMLButtonElement>('[data-el="cancel"]');
  const detectCancelRow = root.querySelector<HTMLElement>(
    '[data-el="cancel-row"]',
  );
  const undoBtn = q<HTMLButtonElement>('[data-el="undo-btn"]');
  const clearBtn = q<HTMLButtonElement>('[data-el="clear-btn"]');
  const applyAllBtn = q<HTMLButtonElement>('[data-el="apply-all-btn"]');
  const applyBtn = q<HTMLButtonElement>('[data-el="apply-btn"]');
  const applyLabelEl = q('[data-el="apply-label"]');
  const copyNote = q('[data-el="copy-note"]');
  const editorHint = q('[data-el="editor-hint"]');
  const strip = q('[data-el="filmstrip"]');
  const stripAddBtn = q<HTMLButtonElement>('[data-el="strip-add"]');
  const widgetTitle = q('[data-el="widget-title"]');
  const procTitle = q('[data-el="proc-title"]');
  const procSub = q('[data-el="proc-sub"]');
  const procMeter = q('[data-el="proc-meter"]');
  const procBar = q('[data-el="proc-bar"]');
  const procFill = q('[data-el="proc-fill"]');
  const procCount = q('[data-el="proc-count"]');
  const procPct = q('[data-el="proc-pct"]');
  const donePreview = q('[data-el="done-preview"]');
  const doneTitle = q('[data-el="done-title"]');
  const doneSub = q('[data-el="done-sub"]');
  const doneFile = q('[data-el="done-file"]');
  const doneOld = q('[data-el="done-old"]');
  const doneActions = q('[data-el="done-actions"]');
  const doneStatus = q('[data-el="done-status"]');
  const downloadBtn = q('[data-el="download-btn"]');
  const downloadLabelEl = q('[data-el="download-label"]');
  const anotherBtn = q('[data-el="another-btn"]');
  const errTitle = q('[data-el="err-title"]');
  const errMessage = q('[data-el="err-message"]');
  // The editor's "Start over" and the error panel's "Try another file" share
  // this data-el; q() would only bind the first, leaving the error button dead.
  const tryAnotherBtns = root.querySelectorAll<HTMLButtonElement>(
    '[data-el="try-another-btn"]',
  );

  /** The page's own heading for the widget, to go back to on reset. */
  const restingTitle = widgetTitle.textContent;

  // ---- State ----
  let items: Item[] = [];
  let active = -1;
  let stageImg: HTMLCanvasElement | null = null; // active item, at stage resolution
  let effect: Effect = defaultEffect; // each page's default; switchable in place
  const defaultStrength = clamp(
    parseInt(root.dataset.defaultStrength ?? "", 10) || 3,
    1,
    5,
  );
  let strength = defaultStrength;
  let results: Result[] = [];
  let doneUrl: string | null = null;
  /** Names already handed to the browser for these images, lowercased. */
  let handedOut = new Set<string>();
  let zipName = "";
  let detectBusy = false;
  let detectCancelled = false;
  // Set when the runtime can't start at all — retrying won't help, so the
  // button goes away rather than offering something that can only fail.
  let detectDead = false;
  // The image on its way to the stage. Until it lands the stage still shows
  // the last one, so nothing may be drawn on it, and edits wait their turn.
  let view: Promise<void> = Promise.resolve();
  let viewGen = 0;
  let viewLoading = false;

  /** Regions of the item currently on the stage. Empty array when none loaded. */
  function regions(): Rect[] {
    return active >= 0 && items[active] ? items[active].regions : [];
  }
  function totalRegions(): number {
    return items.reduce((n, it) => n + it.regions.length, 0);
  }
  function itemsWithRegions(): Item[] {
    return items.filter((it) => it.regions.length > 0);
  }

  function showPanel(name: Panel, scroll = false) {
    for (const [k, el] of Object.entries(panels)) el.hidden = k !== name;
    setFocus(root, name === "editor", scroll);
    if (name === "editor") tools.view.refresh();
  }

  // Drawing, hit-testing and the pointer/keyboard bindings all live in
  // ./regions — the same code the PDF tool drives. This module only has to say
  // what is on the stage and what to do when it changes.
  const editor = createRegionEditor({
    stage,
    getRegions: regions,
    getStageImg: () => (viewLoading ? null : stageImg),
    getEffect: () => effect,
    getStrength: () => strength,
    getTool: () => toolOf(root),
    onEdit: (kind, action) => {
      if (kind === "commit" && action) {
        const box = regions()[editor.selected()]?.id;
        history.commit(
          ACTION_LABEL[action] + onImage(),
          items[active],
          isGradual(action) ? `${action} ${box}` : undefined,
        );
        renderStrip();
      }
      updateHint(
        kind === "step"
          ? `Box ${editor.selected() + 1} of ${regions().length}${onImage()} selected.`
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
    noun: "image",
  });

  // ---- History ----
  const history = createHistory(() => items);

  /** " on image 2", or nothing when there is only one. */
  function onImage(): string {
    return items.length > 1 ? ` on image ${active + 1}` : "";
  }

  /** After any change made outside the editor: store it, then redraw. */
  function changed(label: string, note?: string) {
    history.commit(label, items[active]);
    refresh(note);
  }

  function refresh(note?: string) {
    editor.setSelected(-1);
    renderStrip();
    updateHint(note);
    editor.draw();
  }

  /** Run an edit once the right image is on the stage and no drag is in flight. */
  async function edit(fn: () => void | Promise<void>) {
    await view;
    if (!items[active] || !editor.isIdle()) return;
    await fn();
  }

  async function undo() {
    const step = history.undo();
    if (!step) return;
    // Go back to where it happened, unless what's on screen changed with it.
    const at = items.indexOf(step.view);
    if (at >= 0 && at !== active && !step.before.has(items[active]))
      await setActive(at);
    refresh(`Undid ${step.label}.`);
  }

  // Repaint the hint line and re-derive every button's enabled state.
  //
  // `note` replaces the computed hint for one-off messages ("Copied 3 boxes
  // onto all 12 images"). It exists because this function owns editorHint
  // outright: a caller that set editorHint.textContent itself and then called
  // updateHint() had its message silently overwritten on the next line.
  function updateHint(note?: string) {
    const n = regions().length;
    const batch = items.length > 1;
    const where = batch ? ` on image ${active + 1}` : "";
    let hint: string;
    if (n === 0) {
      hint =
        toolOf(root) === "move"
          ? `Choose ${isTouch() ? "Draw" : "Draw or Add box"}, then cover the area you want to hide${where}.`
          : batch
            ? `Drag a box over the area you want to hide${where}. Each image keeps its own boxes.`
            : "Drag a box over the area you want to hide. Add as many as you need.";
    } else {
      const verb = EFFECT_VERB[effect];
      hint = `${plural(n, "area")}${where} will be ${verb}. ${toolOf(root) === "move" ? "Choose Draw to add more, or to change one." : "Drag to add more, or click one to move, resize, or delete it."}`;
    }
    editorHint.textContent = note ?? hint;
    syncControls();
  }

  // Button enabled/disabled/label state, split out of updateHint so it can be
  // re-derived without overwriting a one-off note that is still on screen.
  function syncControls() {
    const n = regions().length;
    tools.sync();
    const batch = items.length > 1;
    // Clearing an image or undoing the last step disables the very button that
    // was pressed, which would drop keyboard focus to the top of the document.
    const focused = document.activeElement;
    undoBtn.disabled = !history.canUndo();
    clearBtn.disabled = n === 0;
    if (focused === clearBtn && clearBtn.disabled) undoBtn.focus();
    else if (focused === undoBtn && undoBtn.disabled)
      stage.focus({ preventScroll: true });
    applyAllBtn.disabled = n === 0 || items.length < 2;
    applyAllBtn.hidden = items.length < 2;
    const does = describeEffect(batch);
    if (effectNote.textContent !== does) effectNote.textContent = does;
    copyNote.hidden = applyAllBtn.disabled;
    copyNote.textContent = copyNote.hidden ? "" : describeCopy(n);

    if (detectBtn) {
      detectBtn.hidden = !detectKind || detectDead;
      detectBtn.disabled = detectBusy || items.length === 0;
      if (detectLabelEl && !detectBusy) {
        const base = detectLabelEl.dataset.base ?? "Find";
        detectLabelEl.textContent = batch
          ? `${base} in all ${items.length}`
          : base;
      }
    }

    // Export is enabled by ANY marked-up image, not just the visible one.
    const total = totalRegions();
    applyBtn.disabled = total === 0;
    const base =
      applyLabelEl.dataset.base ?? applyLabelEl.textContent ?? "Apply";
    const marked = itemsWithRegions().length;
    applyLabelEl.textContent =
      batch && marked > 0 ? `${base} (${marked}/${items.length})` : base;
  }

  const boxes = (n: number) => `${n} ${n === 1 ? "box" : "boxes"}`;

  /** What the chosen effect does, and when it's the wrong one. */
  function describeEffect(batch: boolean): string {
    const all = batch ? "every box on every image" : "every box";
    if (effect === "blackout")
      return `Covers ${all} with solid black. Nothing under it is kept.`;
    const [does, done] =
      effect === "blur" ? ["Blurs", "Blurred"] : ["Pixelates", "Pixelated"];
    return `${does} ${all}. ${done} text can sometimes be worked out, so use Black out for names, numbers and other identifiers.`;
  }

  /** What "Copy boxes to all" is about to do. */
  function describeCopy(n: number): string {
    const others = items.length - 1;
    const what =
      n === 1
        ? "the box on this image"
        : `${n === 2 ? "both" : `all ${n}`} boxes on this image${editor.selected() >= 0 ? ", not just the selected one," : ""}`;
    return `Copies ${what} to the ${others === 1 ? "other image" : `${others} other images`}. ${mixedShapes()}`.trim();
  }

  /**
   * Which images have a different shape from this one. Resolution alone makes
   * no difference: a box is copied to the same relative place.
   */
  function mixedShapes(): string {
    const shape = items[active].iw / items[active].ih;
    const ns = items.flatMap((it, i) =>
      Math.abs(it.iw / it.ih / shape - 1) > 0.02 ? [i + 1] : [],
    );
    if (!ns.length) return "";
    const who =
      ns.length > 6
        ? `${ns.length} images are`
        : ns.length === 1
          ? `Image ${ns[0]} is`
          : `Images ${listNumbers(ns)} are`;
    return `${who} a different shape, so check where the boxes land.`;
  }

  // ---- Filmstrip ----
  const pageStrip = createPageStrip<Item>({
    strip,
    label: (it, i, total) =>
      `Image ${i + 1} of ${total}: ${it.file.name}${it.regions.length ? `, ${plural(it.regions.length, "area")} marked` : ", no areas marked"}`,
    onPick: (i) => {
      if (i !== active) void setActive(i);
    },
  });
  function renderStrip() {
    pageStrip.render(items, active);
  }

  // ---- Strength control (hidden for blackout, which ignores it) ----
  strengthInput?.addEventListener("input", () => {
    strength = parseInt(strengthInput.value, 10) || defaultStrength;
    editor.draw();
  });

  // ---- Effect switch ----
  const PILL: Record<Effect, string> = {
    blur: "BLURRED",
    pixelate: "PIXELATED",
    blackout: "REDACTED",
  };
  effectSeg?.addEventListener("change", (e) => {
    const input = e.target as HTMLInputElement;
    const v = input.value;
    effect = v === "pixelate" ? "pixelate" : v === "blackout" ? "blackout" : "blur";
    if (strengthRow) strengthRow.hidden = effect === "blackout";
    if (pillTo) pillTo.textContent = PILL[effect];
    if (input.dataset.apply) applyLabelEl.dataset.base = input.dataset.apply;
    updateHint();
    editor.draw();
  });

  undoBtn.addEventListener("click", () => void edit(undo));
  clearBtn.addEventListener("click", () =>
    void edit(() => {
      items[active].regions = [];
      changed(
        `clearing ${items.length > 1 ? `image ${active + 1}` : "the image"}`,
      );
    }),
  );

  // Copy the current image's boxes onto every other image in the batch. The
  // whole point of bulk mode: listing/dashcam photos are framed alike, so one
  // box over the plate usually lands correctly on all of them. Boxes are
  // normalised, so this survives differing pixel dimensions.
  applyAllBtn.addEventListener("click", () =>
    void edit(() => {
      const n = regions().length;
      if (!n) return;
      const to = copyRegions(items[active], items);
      changed(
        `copying ${boxes(n)} to ${plural(to, "image")}`,
        to
          ? `Copied ${boxes(n)} to ${plural(to, "other image")}. ${mixedShapes() || "Click any thumbnail to check and adjust it."}`
          : "Every other image already has these boxes, so nothing was added.",
      );
    }),
  );

  // ---- Auto-detection ----
  //
  // The detector proposes boxes; it never applies them. Everything it finds
  // lands in items[].regions as an ordinary Rect the user can move, resize or
  // delete, and export still needs an explicit click. Recall is good, not
  // perfect, so the copy below always asks the user to check the result.

  // A detected box is tight — YuNet frames eyebrows-to-chin, ear-to-ear, which
  // leaves identifiable hair and jawline outside the blur. Plates need far less
  // (over-padding there just obscures bodywork).
  const DETECT_PAD: Record<
    DetectKind,
    { x: number; top: number; bot: number }
  > = {
    face: { x: 0.14, top: 0.28, bot: 0.14 },
    plate: { x: 0.1, top: 0.12, bot: 0.12 },
  };
  // Longest side we decode to for detection. Above the model's own input, well
  // below full res — the point is to keep memory flat across a batch.
  const DETECT_SOURCE_MAX = 1024;
  const DETECT_DEDUPE_IOU = 0.35;
  const MAX_REGIONS_PER_ITEM = 60;

  function rectIou(a: Rect, b: Rect): number {
    const x1 = Math.max(a.x, b.x);
    const y1 = Math.max(a.y, b.y);
    const x2 = Math.min(a.x + a.w, b.x + b.w);
    const y2 = Math.min(a.y + a.h, b.y + b.h);
    const iw = x2 - x1;
    const ih = y2 - y1;
    if (iw <= 0 || ih <= 0) return 0;
    const inter = iw * ih;
    return inter / (a.w * a.h + b.w * b.h - inter);
  }

  /**
   * Merge detections into one item's regions. Returns how many were added.
   *
   * Merges, never replaces: hand-drawn boxes are the user's work. Skipping anything that overlaps an
   * existing box also makes re-running detect idempotent.
   */
  function addDetections(it: Item, dets: Detection[]): number {
    if (!detectKind) return 0;
    const pad = DETECT_PAD[detectKind];
    let added = 0;

    for (const d of dets) {
      if (it.regions.length >= MAX_REGIONS_PER_ITEM) break;

      const px = d.w * pad.x;
      const x = clamp(d.x - px, 0, 1);
      const y = clamp(d.y - d.h * pad.top, 0, 1);
      const r: Rect = {
        x,
        y,
        w: clamp(d.x + d.w + px, 0, 1) - x,
        h: clamp(d.y + d.h + d.h * pad.bot, 0, 1) - y,
      };

      // Same floor the manual path enforces on pointerup — a detector box the
      // drag path would have rejected is an inconsistency users hit on resize.
      if (r.w < MIN_REGION || r.h < MIN_REGION) continue;
      if (it.regions.some((e) => rectIou(e, r) > DETECT_DEDUPE_IOU)) continue;

      it.regions.push(r);
      added++;
    }
    return added;
  }

  function setDetectBusy(on: boolean, label?: string) {
    detectBusy = on;
    if (detectSpin) detectSpin.hidden = !on;
    if (detectBtn) detectBtn.setAttribute("aria-busy", on ? "true" : "false");
    if (detectLabelEl && label) detectLabelEl.textContent = label;
  }

  /** Plain-language, never a stack. Detection failing must not lose any work. */
  function detectMessage(e: unknown): string {
    const reason =
      e && typeof e === "object" && "reason" in e
        ? (e as { reason: string }).reason
        : "run";
    if (reason === "fetch")
      return `Couldn't load the ${detectOne} finder. You may be offline. You can still draw boxes by hand.`;
    if (reason === "unsupported" || reason === "init")
      return `The ${detectOne} finder can't run in this browser. Draw boxes by hand instead; everything else works.`;
    return `The ${detectOne} finder ran into a problem. Draw boxes by hand instead.`;
  }

  /** Decode one queued item small enough for the detector, aspect preserved. */
  function decodeForDetect(it: Item): Promise<ImageBitmap> {
    const long = Math.max(it.iw, it.ih);
    if (long <= DETECT_SOURCE_MAX) return createImageBitmap(it.file);
    // Supplying only one dimension keeps the aspect ratio.
    return createImageBitmap(
      it.file,
      it.iw >= it.ih
        ? { resizeWidth: DETECT_SOURCE_MAX, resizeQuality: "high" }
        : { resizeHeight: DETECT_SOURCE_MAX, resizeQuality: "high" },
    );
  }

  function foundSummary(added: number, imagesHit: number, skipped: number) {
    const tail = skipped
      ? ` (${plural(skipped, "image")} couldn't be scanned.)`
      : "";
    if (added === 0) {
      return `No ${detectNoun} found automatically. Drag a box over anything you want to hide.${tail}`;
    }
    const where =
      items.length > 1
        ? ` across ${imagesHit} of ${items.length} images. Click each thumbnail to check them`
        : ". Check the boxes";
    return `Found ${plural(added, detectOne)}${where}, and add any the finder missed.${tail}`;
  }

  async function runDetect() {
    if (!detectKind || detectBusy || items.length === 0) return;
    // Never mutate regions mid-drag: the editor's selection indexes into that
    // array, so splicing it underneath a live drag corrupts the interaction.
    if (!editor.isIdle()) return;

    const batch = items.length > 1;
    setDetectBusy(true, "Loading…");
    updateHint(`Looking for ${detectNoun}…`);

    let added = 0;
    let imagesHit = 0;
    let skipped = 0;
    detectCancelled = false;

    try {
      // The module chunk itself is a network fetch, so losing connectivity
      // fails here rather than inside detect(). Report it as such — "you may be
      // offline" is far more useful than a generic failure.
      const { detect, prewarm } = await import("./detect").catch(() => {
        throw { reason: "fetch" };
      });

      if (!batch) {
        setDetectBusy(true, "Finding…");
        // The active item is already decoded at stage resolution, so a
        // single-image run costs no extra decode.
        const it = items[active];
        if (stageImg && it) {
          const dets = await detect(detectKind, stageImg);
          // A drag may have started while the finder was running.
          while (!editor.isIdle()) await raf();
          if (items[active] !== it) return;
          added = addDetections(it, dets);
        }
        if (added) imagesHit = 1;
        updateHint(foundSummary(added, imagesHit, skipped));
        return;
      }

      // Batch: same shape as apply() — processing panel, meter, yield a frame
      // between items so progress actually paints.
      procTitle.textContent = `Looking for ${detectNoun} in ${plural(items.length, "image")}`;
      procSub.textContent = "Running on your device";
      procMeter.hidden = false;
      if (detectCancelRow) detectCancelRow.hidden = false;
      setProgress(0, items.length, `0 of ${items.length}`);
      widgetTitle.textContent = "Finding…";
      showPanel("processing");
      await raf();

      // Fetch runtime + weights before the bar starts, so the first tick isn't
      // a multi-second stall on a 13MB download.
      await prewarm(detectKind);

      for (let i = 0; i < items.length && !detectCancelled; i++) {
        setProgress(
          i,
          items.length,
          `${i + 1} of ${items.length} · ${items[i].file.name}`,
        );
        await raf();
        let bmp: ImageBitmap | null = null;
        try {
          const src =
            i === active && stageImg
              ? stageImg
              : (bmp = await decodeForDetect(items[i]));
          const n = addDetections(items[i], await detect(detectKind, src));
          added += n;
          if (n) imagesHit++;
        } catch {
          // One unreadable image must not abandon the whole batch.
          skipped++;
        } finally {
          bmp?.close();
        }
      }
      setProgress(items.length, items.length, "");
      showPanel("editor");
      updateHint(
        detectCancelled
          ? `Stopped. ${foundSummary(added, imagesHit, skipped)}`
          : foundSummary(added, imagesHit, skipped),
      );
    } catch (e) {
      // Deliberately NOT showError(): its only exit is reset(), which would
      // release every item and destroy boxes the user drew by hand. A failed
      // optional helper must never cost the user work.
      if (
        e &&
        typeof e === "object" &&
        "reason" in e &&
        ((e as { reason: string }).reason === "init" ||
          (e as { reason: string }).reason === "unsupported")
      ) {
        detectDead = true;
      }
      showPanel("editor");
      updateHint(detectMessage(e));
    } finally {
      if (detectCancelRow) detectCancelRow.hidden = true;
      history.commit(`adding the ${detectNoun} it found`, items[active]);
      setTitle();
      setDetectBusy(false);
      // syncControls, not updateHint — the summary message must survive.
      syncControls();
      renderStrip();
      editor.draw();
      // The button's ancestor was hidden while the processing panel was up, so
      // focus fell to <body>. Put it back where the user left it.
      if (detectBtn && !detectBtn.hidden && !detectBtn.disabled)
        detectBtn.focus();
    }
  }

  detectBtn?.addEventListener("click", () => void runDetect());
  detectCancelBtn?.addEventListener("click", () => {
    detectCancelled = true;
  });

  // ---- File intake ----
  function formatBytes(b: number): string {
    if (b < 1024) return b + " B";
    if (b < 1024 * 1024) return (b / 1024).toFixed(1) + " KB";
    return (b / (1024 * 1024)).toFixed(1) + " MB";
  }

  async function makeThumb(bmp: ImageBitmap): Promise<string> {
    const scale = Math.min(1, THUMB / Math.max(bmp.width, bmp.height));
    const t = makeCanvas(bmp.width * scale, bmp.height * scale);
    t.ctx.imageSmoothingEnabled = true;
    t.ctx.imageSmoothingQuality = "high";
    t.ctx.drawImage(bmp, 0, 0, t.canvas.width, t.canvas.height);
    const blob = await new Promise<Blob | null>((res) =>
      t.canvas.toBlob(res, "image/jpeg", 0.7),
    );
    return blob ? URL.createObjectURL(blob) : "";
  }

  function setProgress(done: number, total: number, label: string) {
    const pct = total ? Math.round((done / total) * 100) : 0;
    procFill.style.width = pct + "%";
    procBar.setAttribute("aria-valuenow", String(pct));
    procCount.textContent = label;
    procPct.textContent = pct + "%";
  }

  function setTitle() {
    widgetTitle.textContent =
      items.length > 1
        ? `Image ${active + 1} of ${items.length}`
        : "Draw over what to hide";
  }

  /** Build the stage canvas for one item. Decodes, draws, releases. */
  function setActive(i: number): Promise<void> {
    view = loadView(i);
    return view;
  }

  async function loadView(i: number) {
    const it = items[i];
    if (!it) return;
    active = i;
    editor.setSelected(-1);
    const gen = ++viewGen;
    viewLoading = true;
    let bmp: ImageBitmap | null = null;
    try {
      bmp = await createImageBitmap(it.file);
      // Someone moved on before this image was ready.
      if (gen !== viewGen) return;
      stage.style.aspectRatio = `${it.iw} / ${it.ih}`;
      putOnStage(bmp);
      viewLoading = false;
      tools.view.refresh(true);
    } catch {
      if (gen !== viewGen) return;
      // It opened a moment ago, so the file has moved or changed since. Don't
      // leave the last image on the stage under this one's number.
      stage.getContext("2d")!.clearRect(0, 0, stage.width, stage.height);
      renderStrip();
      updateHint(
        `We couldn't open ${it.file.name} again. If it was moved or renamed, start over and choose it from its new place.`,
      );
      return;
    } finally {
      bmp?.close();
    }
    setTitle();
    renderStrip();
    updateHint();
    editor.draw();
  }

  /** How large to draw it: more once it is zoomed in, up to a limit. */
  const stageSide = () => clamp(tools.view.pixels(), MAX_STAGE, MAX_STAGE * 2);

  function putOnStage(bmp: ImageBitmap) {
    const scale = Math.min(1, stageSide() / Math.max(bmp.width, bmp.height));
    const si = makeCanvas(bmp.width * scale, bmp.height * scale);
    si.ctx.drawImage(bmp, 0, 0, si.canvas.width, si.canvas.height);
    // The finder may still be reading the last one.
    if (stageImg && !detectBusy) releaseCanvas(stageImg);
    stage.width = si.canvas.width;
    stage.height = si.canvas.height;
    stageImg = si.canvas;
  }

  /** Draw the image on the stage again if zooming has outgrown it. */
  async function sharpen() {
    await view;
    const it = items[active];
    if (!it || viewLoading || detectBusy) return;
    const side = Math.min(stageSide(), Math.max(it.iw, it.ih));
    if (side < Math.max(stage.width, stage.height) * 1.1) return;
    const gen = viewGen;
    const bmp = await createImageBitmap(it.file).catch(() => null);
    while (!editor.isIdle()) await raf();
    // What's there is still right, only softer.
    if (bmp && gen === viewGen && !detectBusy) {
      putOnStage(bmp);
      editor.draw();
    }
    bmp?.close();
  }

  /** What the picker offers and the page promises. */
  function isSupported(f: File): boolean {
    // Some systems hand over a dropped file without a type.
    return f.type
      ? /^image\/(p?jpe?g|png|webp)$/i.test(f.type)
      : /\.(jpe?g|jfif|png|webp)$/i.test(f.name);
  }

  /** Add files to the queue — used by both first drop and "Add more". */
  async function acceptFiles(list: File[], append = false) {
    // Adding to a batch must not cost the boxes already drawn on it, and the
    // error panel's only exit starts over.
    const refuse = (title: string, message: string) => {
      if (!append) return showError(title, message);
      showPanel("editor");
      setTitle();
      updateHint(`${title}. ${message}`);
    };
    const imgs = list.filter(isSupported);
    const wrongType = list.filter((f) => !isSupported(f));
    if (imgs.length === 0) {
      refuse(
        "Unsupported file type",
        "Please choose JPEG, PNG or WebP images.",
      );
      return;
    }

    const room = MAX_FILES - (append ? items.length : 0);
    const chosen = imgs.slice(0, Math.max(0, room));
    const dropped = imgs.length - chosen.length;
    if (chosen.length === 0) {
      refuse(
        "That's too many images",
        `You can work on up to ${MAX_FILES} images at once. Finish this batch, then start another.`,
      );
      return;
    }

    // Decoding a large batch takes a moment — show the working state.
    const showLoader = chosen.length > 1;
    if (showLoader) {
      procTitle.textContent = "Loading your images";
      procSub.textContent =
        "Reading your images…";
      procMeter.hidden = false;
      setProgress(0, chosen.length, `0 of ${chosen.length}`);
      widgetTitle.textContent = "Loading…";
      showPanel("processing");
      await raf();
    }

    const accepted: Item[] = [];
    const skipped: string[] = [];
    for (let i = 0; i < chosen.length; i++) {
      const f = chosen[i];
      if (showLoader) {
        setProgress(
          i,
          chosen.length,
          `${i + 1} of ${chosen.length} · ${f.name}`,
        );
        await raf();
      }
      if (f.size > MAX_SIZE_BYTES) {
        skipped.push(`${f.name} (${formatBytes(f.size)})`);
        continue;
      }
      let bmp: ImageBitmap | null = null;
      try {
        bmp = await createImageBitmap(f);
        const thumbUrl = await makeThumb(bmp);
        accepted.push({
          file: f,
          iw: bmp.width,
          ih: bmp.height,
          thumbUrl,
          regions: [],
        });
      } catch {
        skipped.push(f.name);
      } finally {
        bmp?.close();
      }
    }

    if (accepted.length === 0) {
      refuse(
        "We couldn't open those images",
        skipped.length === 1
          ? `${skipped[0]} is over the ${MAX_SIZE_MB} MB limit, corrupted, or in a format your browser cannot decode.`
          : `None of those files could be opened. They may be over the ${MAX_SIZE_MB} MB limit, corrupted, or in a format your browser cannot decode.`,
      );
      return;
    }

    if (append) {
      items = items.concat(accepted);
    } else {
      releaseItems();
      items = accepted;
      history.reset();
    }

    if (strengthInput) strengthInput.value = String(strength);
    await setActive(append ? items.length - accepted.length : 0);
    showPanel("editor", !append);

    // Non-fatal: some files were left out. Say so without losing the good ones.
    const notes: string[] = [];
    if (skipped.length)
      notes.push(
        `Skipped ${plural(skipped.length, "file")}: ${skipped.slice(0, 3).join(", ")}${skipped.length > 3 ? "…" : ""}.`,
      );
    if (wrongType.length)
      notes.push(
        `Left out ${plural(wrongType.length, "file")} that ${wrongType.length === 1 ? "isn't" : "aren't"} JPEG, PNG or WebP: ${wrongType
          .slice(0, 3)
          .map((f) => f.name)
          .join(", ")}${wrongType.length > 3 ? "…" : ""}.`,
      );
    if (dropped > 0)
      notes.push(`Only the first ${MAX_FILES} images were added.`);
    if (notes.length) editorHint.textContent = notes.join(" ");
  }

  // ---- Apply + export ----

  /** Bake the regions into one image at full resolution. */
  async function renderOne(it: Item, taken: Set<string>): Promise<Result> {
    let bmp: ImageBitmap | null = null;
    try {
      bmp = await createImageBitmap(it.file);
      const out = bakeRegions(bmp, it.iw, it.ih, it.regions, effect, strength);

      const isJpeg = it.file.type
        ? /jpe?g/i.test(it.file.type)
        : /\.(jpe?g|jfif)$/i.test(it.file.name);
      // WebP comes out as PNG: Safari can't write WebP from a canvas.
      const outType = isJpeg ? "image/jpeg" : "image/png";
      const blob = await new Promise<Blob>((resolve, reject) => {
        out.toBlob(
          (b) => (b ? resolve(b) : reject(new Error("encode failed"))),
          outType,
          0.92,
        );
      });
      releaseCanvas(out);
      const stem = it.file.name.replace(/\.[^.]+$/, "");
      // Name it after what the browser really wrote, not what it was asked for.
      const ext = blob.type === "image/jpeg" ? "jpg" : "png";
      return {
        name: uniqueName(`${stem}-${EFFECT_SUFFIX[effect]}.${ext}`, taken),
        blob,
        areas: it.regions.length,
      };
    } finally {
      bmp?.close();
    }
  }

  async function apply() {
    const pending = itemsWithRegions();
    if (pending.length === 0) return;
    const batch = pending.length > 1;

    procTitle.textContent = batch
      ? `Rendering ${plural(pending.length, "image")}`
      : "Rendering your image";
    procSub.textContent = "Baking the effect in at full resolution";
    procMeter.hidden = !batch;
    setProgress(0, pending.length, batch ? `0 of ${pending.length}` : "");
    widgetTitle.textContent = "Applying…";
    const scrolled = window.scrollY;
    showPanel("processing");
    reveal(root, panels.processing);
    procTitle.focus({ preventScroll: true });

    // Yield a frame so the processing state paints before the (sync) encode.
    await raf();

    results = [];
    // Not the name of one downloaded before, or the browser would number this
    // one and leave the two hard to tell apart.
    const taken = new Set(handedOut);
    let at = 0;
    try {
      for (let i = 0; i < pending.length; i++) {
        at = i;
        if (batch) {
          setProgress(
            i,
            pending.length,
            `${i + 1} of ${pending.length} · ${pending[i].file.name}`,
          );
          await raf();
        }
        results.push(await renderOne(pending[i], taken));
      }
      setProgress(pending.length, pending.length, "");
      showDone();
    } catch (e) {
      console.error("[redact] export failed", e);
      // Back to the editor, never showError: its only exit would throw away
      // every box. Nothing is offered for download from a half-done batch.
      results = [];
      showPanel("editor");
      setTitle();
      refresh();
      window.scrollTo({ top: scrolled, behavior: "instant" });
      applyBtn.focus({ preventScroll: true });
      await raf();
      updateHint(
        `We couldn't finish ${pending[at].file.name}, so nothing was exported. Your boxes are still here. It may be too large for this browser: try ${batch ? "fewer images at once or " : ""}a smaller version.`,
      );
    }
  }
  applyBtn.addEventListener("click", apply);

  function showDone() {
    if (results.length === 0) return;
    if (doneUrl) URL.revokeObjectURL(doneUrl);
    const first = results[0];
    doneUrl = URL.createObjectURL(first.blob);
    donePreview.innerHTML = "";
    const img = document.createElement("img");
    img.src = doneUrl;
    img.alt = `Your image with ${plural(first.areas, "area")} ${EFFECT_VERB[effect]}`;
    img.decoding = "async";
    donePreview.appendChild(img);

    zipName = uniqueName(
      `${EFFECT_SUFFIX[effect]}-images.zip`,
      new Set(handedOut),
    );
    doneOld.hidden = !handedOut.size;
    doneOld.textContent = handedOut.size
      ? "This replaces what you downloaded earlier. Delete that, so it isn't sent by mistake."
      : "";

    const areas = results.reduce((n, r) => n + r.areas, 0);
    const bytes = results.reduce((n, r) => n + r.blob.size, 0);
    const batch = results.length > 1;
    const left = items.length - results.length;
    const notes = [
      `${boxes(areas)} ${EFFECT_VERB[effect]}${batch ? ` on ${results.length} images` : ""}. It's part of the picture now, so it can't be taken off.`,
    ];
    if (left)
      notes.push(
        `${plural(left, "image")} with no boxes ${left === 1 ? "was" : "were"} left out.`,
      );
    if (itemsWithRegions().some((it) => /webp$/i.test(it.file.type || it.file.name)))
      notes.push("WebP images are saved as PNG.");
    doneTitle.textContent = batch
      ? `Your ${results.length} images are ready`
      : "Your image is ready";
    doneSub.textContent = notes.join(" ");
    doneFile.textContent = batch
      ? `${zipName} · ${results.length} files · ${formatBytes(bytes)}`
      : `${first.name} · ${formatBytes(bytes)}`;
    doneStatus.textContent = "";
    downloadLabelEl.textContent = batch ? "Download all (.zip)" : "Download";
    widgetTitle.textContent = "Ready to download";
    showPanel("done");
    doneTitle.focus({ preventScroll: true });
    reveal(root, doneActions);
  }

  /** Back to the boxes. The finished files go, so an old one can't be taken. */
  function keepEditing() {
    results = [];
    dropPreview();
    showPanel("editor");
    setTitle();
    refresh(
      "Your boxes are as you left them. Finish again when you've changed them.",
    );
    stage.focus({ preventScroll: true });
    reveal(root, panels.editor);
  }
  q('[data-el="keep-editing-btn"]').addEventListener("click", keepEditing);

  function dropPreview() {
    donePreview.replaceChildren();
    if (doneUrl) URL.revokeObjectURL(doneUrl);
    doneUrl = null;
  }

  function save(file: NamedBlob) {
    saveBlob(file);
    handedOut.add(file.name.toLowerCase());
  }

  async function download() {
    if (results.length === 0) return;
    const start = (file: NamedBlob) => {
      save(file);
      doneStatus.textContent = `Download started: ${file.name}. If it doesn't appear in your downloads, press the button again.`;
    };
    if (results.length === 1) return start(results[0]);

    const files = results;
    // Going back to the boxes takes the finished images away, so nothing may
    // be saved after that.
    const current = () => results === files;
    await withProgress(
      downloadBtn,
      {
        label: downloadLabelEl,
        start: packing(0),
        // This line is on screen, where a figure that never moved would look stuck.
        say: () => (doneStatus.textContent = "Making the ZIP…"),
        current,
      },
      async (show) => {
        try {
          const blob = await zipFiles(files, (percent) => show(packing(percent)));
          if (current()) start({ name: zipName, blob });
        } catch (e) {
          // The images are done and only the wrapping failed, so hand them over
          // as they are. A pause between them, or browsers keep only the last.
          console.error("[redact] zip failed", e);
          if (!current()) return;
          doneStatus.textContent = `We couldn't make the ZIP, so your ${files.length} images are downloading one at a time. Your browser may ask you to allow that.`;
          for (const [i, file] of files.entries()) {
            if (!current()) return;
            show(`Downloading ${i + 1} of ${files.length}…`);
            save(file);
            await new Promise((done) => setTimeout(done, 300));
          }
        }
      },
    );
  }
  downloadBtn.addEventListener("click", () => void download());

  // ---- Reset / error ----
  function releaseItems() {
    for (const it of items) if (it.thumbUrl) URL.revokeObjectURL(it.thumbUrl);
    items = [];
    handedOut = new Set();
  }
  function reset() {
    releaseItems();
    history.reset();
    viewGen++;
    viewLoading = false;
    active = -1;
    stageImg = null;
    editor.setSelected(-1);
    results = [];
    dropPreview();
    strip.hidden = true;
    pageStrip.clear();
    tools.view.reset();
    widgetTitle.textContent = restingTitle;
    showPanel("drop");
    reveal(root, panels.drop);
    browseBtn.focus({ preventScroll: true });
  }
  anotherBtn.addEventListener("click", reset);
  tryAnotherBtns.forEach((b) => b.addEventListener("click", reset));

  function showError(title: string, message: string) {
    errTitle.textContent = title;
    errMessage.textContent = message;
    widgetTitle.textContent = "Something went wrong";
    showPanel("error");
    errTitle.focus({ preventScroll: true });
    reveal(root, panels.error);
  }

  // ---- Drop zone wiring ----
  //
  // A change event can't say which control opened the picker, so this flag
  // carries that across: the drop zone's own routes mean "start a new batch",
  // while the filmstrip's + button means "add to the one on screen".
  let appendNext = false;
  const dz = createDropzone({
    dropzone,
    fileInput,
    browseBtn,
    dzTitle,
    idleLabel: "Drag & drop your images",
    dropLabel: "Drop to load your images",
    onFreshSelection: () => {
      appendNext = false;
    },
    onFiles: (files) => void acceptFiles(files, appendNext),
  });
  stripAddBtn.addEventListener("click", () => {
    appendNext = true;
    dz.openPicker();
  });

  // Initial paint.
  updateHint();
}
