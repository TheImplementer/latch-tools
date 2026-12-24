// The redaction editor's tools for the page: Draw or Move page, zoom, Add box
// and the panel that places a box without dragging. The PDF and the image
// controllers both have these and they work the same way.

import { createBoxPanel } from "./boxPanel";
import type { Rect, RegionEditor } from "./regions";
import { createStageView, type StageView } from "./stageView";

export type Tool = "draw" | "move";

export interface EditorToolsOptions {
  root: HTMLElement;
  stage: HTMLCanvasElement;
  editor: RegionEditor;
  getRegions(): Rect[];
  /** Run an edit when it's safe to; see edit() in the controllers. */
  edit(fn: () => void): Promise<void>;
  /** The page is on screen larger than it was drawn for. */
  sharpen(): void;
  /** Draw or Move was chosen. */
  onTool(): void;
  noun: "page" | "image";
}

export interface EditorTools {
  view: StageView;
  /** Bring the box panel up to date with the boxes and the selection. */
  sync(): void;
  /** Bring the selected box on screen. */
  showSelected(): void;
}

/** What a drag on the page does. Kept on the widget, where the styles see it. */
export const toolOf = (root: HTMLElement): Tool =>
  root.dataset.tool === "move" ? "move" : "draw";

/** Was this page opened on something that is worked with a finger? */
export const isTouch = () =>
  matchMedia("(hover: none) and (pointer: coarse)").matches;

export function createEditorTools(opts: EditorToolsOptions): EditorTools {
  const { root, stage, editor, getRegions } = opts;
  const q = <T extends HTMLElement>(name: string) =>
    root.querySelector<T>(`[data-el="${name}"]`)!;
  const seg = q("tool-seg");

  function setTool(tool: Tool) {
    root.dataset.tool = tool;
    seg.querySelector<HTMLInputElement>(`[value="${tool}"]`)!.checked = true;
    stage.style.cursor = "";
  }
  seg.addEventListener("change", (e) => {
    setTool((e.target as HTMLInputElement).value as Tool);
    opts.onTool();
  });
  // The page fills most of a phone's screen. If a finger drew from the start,
  // the first swipe to get past it would leave a box behind.
  setTool(isTouch() ? "move" : "draw");

  let later: ReturnType<typeof setTimeout> | undefined;
  const view = createStageView({
    viewport: q("stage-wrap"),
    surface: stage,
    zoomIn: q<HTMLButtonElement>("zoom-in"),
    zoomOut: q<HTMLButtonElement>("zoom-out"),
    fit: q<HTMLButtonElement>("zoom-fit"),
    level: q("zoom-level"),
    noun: opts.noun,
    focus: () => getRegions()[editor.selected()],
    panning: () => toolOf(root) === "move",
    onZoom() {
      // Outlines and handles keep their size on screen, so draw them again.
      editor.draw();
      clearTimeout(later);
      later = setTimeout(opts.sharpen, 200);
    },
  });

  function showSelected() {
    const box = getRegions()[editor.selected()];
    if (box) view.show(box);
  }

  const panel = createBoxPanel({
    root: q("box-panel"),
    editor,
    getRegions,
    noun: opts.noun,
  });

  q("add-btn").addEventListener("click", () =>
    void opts.edit(() => {
      // So that the new box can be dragged into place.
      setTool("draw");
      editor.add({ ...view.visible() });
      showSelected();
      stage.focus({ preventScroll: true });
    }),
  );

  return { view, sync: panel.sync, showSelected };
}
