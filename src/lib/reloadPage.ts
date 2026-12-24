import type { EarlyStrings } from "./converterStrings";

/**
 * Reload after a part of a tool failed to download, in a way that works.
 *
 * Browsers remember a failed import() until the page is reloaded, so trying
 * again in place can't succeed. A plain reload isn't always enough in Safari's
 * engine either: it also remembers that the <link rel="modulepreload"> Vite
 * adds for the chunk failed. Fetching those files past the cache clears that.
 *
 * Resolves to false, staying on the page, if there is still no connection:
 * better than swapping the tool for the browser's own error page.
 *
 * EarlyFiles.astro also writes this function and the next one into the page as
 * text, because they have to work when no script can be downloaded. So neither
 * can use anything from outside its own body.
 */
export async function reloadPage(): Promise<boolean> {
  const links = document.querySelectorAll<HTMLLinkElement>(
    'link[rel="modulepreload"]',
  );
  try {
    await Promise.all(
      [location.pathname, ...[...links].map((l) => l.href)].map(async (url) => {
        const response = await fetch(url, { cache: "reload" });
        await response.arrayBuffer();
      }),
    );
  } catch {
    return false;
  }
  location.reload();
  return true;
}

/**
 * Makes every `button[data-reload]` in a widget work, and puts one after the
 * message that part of the tool didn't load wherever the widget shows it. A
 * widget with a reload button of its own (`reload-btn`, as an id or a data-el)
 * doesn't get a second one.
 */
export function offerReload(
  widget: HTMLElement,
  words: EarlyStrings,
  reloadPage: () => Promise<boolean>,
) {
  widget.addEventListener("click", async (e) => {
    const button = (e.target as Element).closest<HTMLButtonElement>(
      "button[data-reload]",
    );
    if (!button) return;
    button.disabled = true;
    button.textContent = words.reloading;
    if (await reloadPage()) return;
    button.disabled = false;
    button.textContent = words.notConnected;
    button.focus();
  });

  if (widget.querySelector('#reload-btn, [data-el="reload-btn"]')) return;

  // The message is always set as an element's whole text, so the button goes
  // away with it when the tool says something else.
  new MutationObserver((changes) => {
    for (const { addedNodes } of changes) {
      for (const node of addedNodes) {
        const at = node instanceof HTMLLIElement ? node.firstChild : node;
        if (!(at instanceof Text) || !at.data.startsWith(words.message))
          continue;
        if (at.parentElement!.querySelector("[data-reload]")) continue;
        const button = document.createElement("button");
        button.type = "button";
        button.className = "btn-link";
        button.dataset.reload = "";
        button.textContent = words.reload;
        at.after(" ", button);
      }
    }
  }).observe(widget, { childList: true, subtree: true });
}
