// Placing a box without dragging: add one, go between the ones on the page,
// and set each one's position and size in fields. The same things can be done
// with the arrow keys on the page itself; the fields are for finer control, and
// for people who use neither a mouse nor a full keyboard.

import { clamp, MIN_SIDE, type Rect, type RegionEditor } from "./regions";

export interface BoxPanelOptions {
  root: HTMLElement;
  editor: RegionEditor;
  getRegions(): Rect[];
  /** "page" or "image". */
  noun: string;
}

const SIDES = ["x", "y", "w", "h"] as const;
type Side = (typeof SIDES)[number];

/** Percent, to one decimal place, without a trailing ".0". */
const show = (v: number) => String(Math.round(v * 1000) / 10);

export function createBoxPanel(opts: BoxPanelOptions): { sync(): void } {
  const { root, editor, getRegions } = opts;
  const q = <T extends HTMLElement>(name: string) =>
    root.querySelector<T>(`[data-box="${name}"]`)!;
  const prev = q<HTMLButtonElement>("prev");
  const next = q<HTMLButtonElement>("next");
  const remove = q<HTMLButtonElement>("delete");
  const which = q("which");
  const fields = Object.fromEntries(
    SIDES.map((s) => [s, q<HTMLInputElement>(s)]),
  ) as Record<Side, HTMLInputElement>;

  function sync() {
    const all = getRegions();
    const at = editor.selected();
    const box = all[at];
    which.textContent = box
      ? `Box ${at + 1} of ${all.length}`
      : all.length
        ? `${all.length} on this ${opts.noun}`
        : `None on this ${opts.noun}`;
    prev.disabled = next.disabled = !all.length;
    remove.disabled = !box;
    for (const s of SIDES) {
      const field = fields[s];
      field.disabled = !box;
      // Not while it is being typed in, or "12" could never get past "1".
      if (field !== document.activeElement)
        field.value = box ? show(box[s]) : "";
    }
  }

  function typed(side: Side) {
    const box = getRegions()[editor.selected()];
    const n = parseFloat(fields[side].value) / 100;
    if (!box || !Number.isFinite(n)) return;
    const to = { x: box.x, y: box.y, w: box.w, h: box.h };
    // Kept on the page by moving no further than its edge, or growing no
    // further. A box is never made smaller by being moved.
    if (side === "x") to.x = clamp(n, 0, 1 - box.w);
    else if (side === "y") to.y = clamp(n, 0, 1 - box.h);
    else if (side === "w") to.w = clamp(n, MIN_SIDE, 1 - box.x);
    else to.h = clamp(n, MIN_SIDE, 1 - box.y);
    editor.place(to);
  }

  for (const s of SIDES) {
    fields[s].addEventListener("input", () => typed(s));
    // Show what it was held to, or put back what was there.
    fields[s].addEventListener("blur", sync);
  }
  prev.addEventListener("click", () => editor.step(-1));
  next.addEventListener("click", () => editor.step(1));
  remove.addEventListener("click", () => {
    editor.remove();
    // The button has just disabled itself.
    if (document.activeElement === document.body || remove.disabled)
      (next.disabled ? root.querySelector("summary") : next)?.focus();
  });

  return { sync };
}
