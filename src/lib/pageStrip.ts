// -----------------------------------------------------------------------
// The row of thumbnails under the redaction editor: pages of a PDF, or images
// in a batch.
//
// Buttons are built once per document and updated in place. They used to be
// thrown away and rebuilt after every edit, which took keyboard focus with
// them and sent a long document's strip back to its first page.
// -----------------------------------------------------------------------

import type { Rect } from "./regions";

export interface StripItem {
  thumbUrl: string;
  regions: Rect[];
}

export interface PageStripOptions<T extends StripItem> {
  strip: HTMLElement;
  /** Accessible name, including how many boxes there are. */
  label(item: T, index: number, total: number): string;
  onPick(index: number): void;
  /**
   * PDF pages: show the page number, and draw the bars over the thumbnail.
   * Images don't get bars, because theirs may be blurred or pixelated instead
   * and a black rectangle would misreport it.
   */
  page?(item: T): { w: number; h: number };
}

export interface PageStrip<T extends StripItem> {
  render(items: T[], active: number): void;
  /** One item has a picture now. */
  refresh(index: number): void;
  clear(): void;
}

const SVG = "http://www.w3.org/2000/svg";

export function createPageStrip<T extends StripItem>(
  opts: PageStripOptions<T>,
): PageStrip<T> {
  const { strip } = opts;
  // The images' "Add more" button is in the markup and stays last.
  const tail = strip.firstElementChild;
  let shown: T[] = [];
  let buttons: HTMLButtonElement[] = [];
  let current = -1;

  function clear() {
    for (const b of buttons) b.remove();
    shown = [];
    buttons = [];
    current = -1;
  }

  function build(item: T, i: number): HTMLButtonElement {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "strip-item";
    btn.dataset.thumb = String(i);
    if (opts.page) {
      btn.classList.add("is-page");
      const { w, h } = opts.page(item);
      // Same box and same fit as the picture below it, so the bars line up.
      const bars = document.createElementNS(SVG, "svg");
      bars.setAttribute("class", "strip-bars");
      bars.setAttribute("viewBox", `0 0 ${w} ${h}`);
      bars.setAttribute("aria-hidden", "true");
      btn.appendChild(bars);
      const num = document.createElement("span");
      num.className = "strip-page";
      num.textContent = String(i + 1);
      num.setAttribute("aria-hidden", "true");
      btn.appendChild(num);
    }
    btn.addEventListener("click", () => opts.onPick(i));
    return btn;
  }

  /** The picture can come after its button, or be drawn again. */
  function picture(btn: HTMLButtonElement, url: string) {
    let img = btn.querySelector("img");
    if (!url) return img?.remove();
    if (!img) {
      img = document.createElement("img");
      img.alt = "";
      img.decoding = "async";
      btn.prepend(img);
    }
    if (img.getAttribute("src") !== url) img.src = url;
  }

  function update(btn: HTMLButtonElement, item: T, i: number, active: number) {
    picture(btn, item.thumbUrl);
    btn.classList.toggle("is-active", i === active);
    if (i === active) btn.setAttribute("aria-current", "true");
    else btn.removeAttribute("aria-current");
    btn.setAttribute("aria-label", opts.label(item, i, shown.length));

    let badge = btn.querySelector<HTMLElement>(".strip-badge");
    if (!item.regions.length) badge?.remove();
    else {
      if (!badge) {
        badge = document.createElement("span");
        badge.className = "strip-badge";
        badge.setAttribute("aria-hidden", "true");
        btn.appendChild(badge);
      }
      badge.textContent = String(item.regions.length);
    }

    if (opts.page) {
      const { w, h } = opts.page(item);
      btn.querySelector(".strip-bars")!.replaceChildren(
        ...item.regions.map((r) => {
          const bar = document.createElementNS(SVG, "rect");
          bar.setAttribute("x", String(r.x * w));
          bar.setAttribute("y", String(r.y * h));
          bar.setAttribute("width", String(r.w * w));
          bar.setAttribute("height", String(r.h * h));
          return bar;
        }),
      );
    }
  }

  return {
    render(items, active) {
      strip.hidden = items.length < 2;
      if (items.length < 2) {
        clear();
        return;
      }
      // Appending images keeps the ones already there; anything else is a
      // different document.
      if (shown.some((it, i) => it !== items[i])) clear();
      for (let i = buttons.length; i < items.length; i++) {
        const btn = build(items[i], i);
        strip.insertBefore(btn, tail);
        buttons.push(btn);
      }
      shown = items.slice();
      buttons.forEach((b, i) => update(b, items[i], i, active));

      // Bring the current page into the strip without scrolling the window,
      // which scrollIntoView would do as well.
      const btn = buttons[active];
      if (btn && active !== current) {
        const left = btn.offsetLeft - strip.offsetLeft;
        if (
          left < strip.scrollLeft ||
          left + btn.offsetWidth > strip.scrollLeft + strip.clientWidth
        )
          strip.scrollLeft = left - (strip.clientWidth - btn.offsetWidth) / 2;
      }
      current = active;
    },
    refresh(i) {
      if (buttons[i]) picture(buttons[i], shown[i].thumbUrl);
    },
    clear,
  };
}
