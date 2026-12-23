// The part of /svg-to-png/ and /svg-to-jpg/ that isn't the shared converter:
// how big an SVG is, drawing it at the size asked for, and the size controls and
// preview in SvgConverterWidget.astro.

import { EncodeError, encodeCanvas } from "./canvasConvert";
import { startConverter } from "./converter";

/**
 * Longest side of an output, in pixels. Chrome and Safari both stop at the area
 * of a square this size, and past it a canvas gives no file at all.
 */
export const MAX_SIDE = 16_384;
/** Used when a file gives neither a width and height nor a viewBox. */
const FALLBACK_SIDE = 512;
const PREVIEW_SIDE = 1000;

interface Size {
  width: number;
  height: number;
}
interface Svg extends Size {
  image: HTMLImageElement;
}

/** CSS pixels in each unit an SVG can give its size in. */
const UNITS: Record<string, number> = {
  "": 1,
  px: 1,
  in: 96,
  cm: 96 / 2.54,
  mm: 96 / 25.4,
  q: 96 / 101.6,
  pt: 96 / 72,
  pc: 16,
};

/** 0 for a percentage or em, which depend on the page around the SVG. */
function pixels(value: string | null): number {
  const [, n, unit] =
    /^\s*\+?([\d.]+(?:e[+-]?\d+)?)\s*([a-z%]*)\s*$/i.exec(value ?? "") ?? [];
  const size = Number(n) * UNITS[unit?.toLowerCase()];
  return Number.isFinite(size) ? size : 0;
}

/**
 * Throws if the file isn't a readable SVG.
 *
 * An SVG inside an <img> can't run scripts or fetch anything it links to, so
 * nothing here has to strip them. It goes in as a data: URL because browsers
 * won't give back the pixels of one loaded from a blob: URL if it holds a
 * <foreignObject>, as exports from Illustrator and diagram tools do.
 */
async function readSvg(file: File): Promise<Svg> {
  const doc = new DOMParser().parseFromString(
    await file.text(),
    "image/svg+xml",
  );
  const svg = doc.documentElement;
  if (doc.querySelector("parsererror") || svg.localName !== "svg")
    throw new Error("Not a readable SVG");

  const box = (svg.getAttribute("viewBox") ?? "")
    .trim()
    .split(/[\s,]+/)
    .map(Number);
  const hasBox = box.length === 4 && box[2] > 0 && box[3] > 0;
  let width = pixels(svg.getAttribute("width"));
  let height = pixels(svg.getAttribute("height"));
  if (!width || !height)
    [width, height] = hasBox
      ? [box[2], box[3]]
      : [FALLBACK_SIDE, FALLBACK_SIDE];
  width = Math.max(1, Math.round(width));
  height = Math.max(1, Math.round(height));

  // Without a viewBox the drawing would keep its size on a larger canvas.
  if (!hasBox) svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
  svg.setAttribute("width", String(width));
  svg.setAttribute("height", String(height));

  const image = new Image();
  await new Promise((resolve, reject) => {
    image.onload = resolve;
    image.onerror = () => reject(new Error("The SVG didn't render"));
    image.src =
      "data:image/svg+xml," +
      encodeURIComponent(new XMLSerializer().serializeToString(svg));
  });
  return { image, width, height };
}

function draw(
  image: HTMLImageElement,
  { width, height }: Size,
  background?: string,
  canvas = document.createElement("canvas"),
): HTMLCanvasElement {
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new EncodeError("No canvas context");
  if (background) {
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, width, height);
  }
  ctx.drawImage(image, 0, 0, width, height);
  return canvas;
}

const scaled = (size: Size, by: number): Size => ({
  width: Math.max(1, Math.round(size.width * by)),
  height: Math.max(1, Math.round(size.height * by)),
});

const fits = ({ width, height }: Size) => Math.max(width, height) <= MAX_SIDE;

export function startSvgConverter(type: "image/png" | "image/jpeg"): void {
  const el = <T extends HTMLElement = HTMLElement>(id: string) =>
    document.getElementById(id) as T;
  const buttons = [
    ...document.querySelectorAll<HTMLButtonElement>("#size-buttons button"),
  ];
  const customWidth = el<HTMLInputElement>("custom-w");
  const figure = el("input-preview");
  const canvas = figure.querySelector("canvas")!;
  const max = MAX_SIDE.toLocaleString("en");

  /** "1", "2", "4" or "custom". */
  let choice = "1";
  let background: string | undefined;
  /** The first file, which is the one previewed, and what was read from it. */
  let lead: File | undefined;
  let leadSvg: Svg | undefined;

  const typedWidth = () => parseInt(customWidth.value, 10);
  const badWidth = () =>
    choice === "custom" && !(typedWidth() >= 1 && typedWidth() <= MAX_SIDE);

  function outputSize(svg: Size): Size {
    if (choice !== "custom") return scaled(svg, Number(choice));
    const width = typedWidth();
    return { width, height: scaled(svg, width / svg.width).height };
  }

  function refresh() {
    const size = leadSvg && !badWidth() ? outputSize(leadSvg) : undefined;
    let problem = "";
    if (badWidth()) problem = `Enter a width from 1 to ${max} px.`;
    else if (size && !fits(size))
      problem = `That is over the limit of ${max} px a side. Choose a smaller size.`;

    el("output-val").textContent = size
      ? `${size.width} × ${size.height} px`
      : "";
    el("size-note").textContent = problem;
    customWidth.setAttribute("aria-invalid", String(badWidth()));
    el<HTMLButtonElement>("convert-btn").disabled = Boolean(problem);

    figure.hidden = !size;
    if (!leadSvg || !size) return;
    const longest = Math.max(size.width, size.height);
    const shown = scaled(size, Math.min(1, PREVIEW_SIDE / longest));
    draw(leadSvg.image, shown, background, canvas);
    canvas.setAttribute(
      "aria-label",
      `Preview of the ${type === "image/png" ? "PNG" : "JPG"} at ${size.width} by ${size.height} pixels`,
    );
  }

  for (const button of buttons)
    button.addEventListener("click", () => {
      choice = button.dataset.scale!;
      for (const b of buttons)
        b.setAttribute("aria-pressed", String(b === button));
      el("custom-row").hidden = choice !== "custom";
      refresh();
    });
  customWidth.addEventListener("input", refresh);

  startConverter({
    convert: async (file, options) => {
      const svg = await readSvg(file);
      const size = outputSize(svg);
      if (!fits(size)) throw new EncodeError("Over the size limit");
      return encodeCanvas(
        draw(svg.image, size, options.background),
        type,
        options.quality,
      );
    },
    onChange: async (files, options) => {
      background = options.background;
      const first = files[0];
      if (first !== lead) {
        lead = first;
        leadSvg = undefined;
        refresh();
        // One that can't be read has no preview. Converting it says why.
        const svg = first && (await readSvg(first).catch(() => undefined));
        if (first !== lead) return;
        leadSvg = svg;
      }
      refresh();
    },
  });
}
