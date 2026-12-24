// Previous, a page number you can type, and Next. Used by the editor and by
// the finished copy; knows nothing about what a page is.

export interface PageNavOptions {
  root: HTMLElement;
  onGo(index: number): void;
}

export interface PageNav {
  /** `active` is 0-based. Hidden when there is only one page. */
  render(active: number, total: number): void;
}

export function createPageNav({ root, onGo }: PageNavOptions): PageNav {
  const q = <T extends HTMLElement>(name: string) =>
    root.querySelector<T>(`[data-nav="${name}"]`)!;
  const prev = q<HTMLButtonElement>("prev");
  const next = q<HTMLButtonElement>("next");
  const input = q<HTMLInputElement>("page");
  const count = q("total");
  let active = 0;
  let total = 0;

  const go = (to: number) => {
    if (to >= 0 && to < total && to !== active) onGo(to);
  };
  prev.addEventListener("click", () => go(active - 1));
  next.addEventListener("click", () => go(active + 1));
  input.addEventListener("focus", () => {
    input.select();
    // In Safari, selecting stops it scrolling to the field by itself.
    input.scrollIntoView({ block: "nearest" });
  });
  input.addEventListener("change", () => {
    const n = parseInt(input.value, 10);
    const to = Math.min(Math.max(n, 1), total) - 1;
    if (Number.isNaN(n) || to === active) input.value = String(active + 1);
    else go(to);
  });

  return {
    render(a, t) {
      active = a;
      total = t;
      root.hidden = total < 2;
      input.value = String(active + 1);
      count.textContent = String(total);
      // Not `disabled`: that would drop focus from the button someone is
      // pressing to step through the document, at the moment they reach the end.
      prev.setAttribute("aria-disabled", String(active <= 0));
      next.setAttribute("aria-disabled", String(active >= total - 1));
    },
  };
}
