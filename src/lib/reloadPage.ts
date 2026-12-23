/**
 * Puts a "Reload the page" button after LOAD_FAILED_MESSAGE wherever a widget
 * shows it, and makes the button work.
 *
 * An import() that failed once keeps failing until the page is loaded again, so
 * trying again in place can't help. A plain reload isn't enough in Safari's
 * engine either: it remembers that the <link rel="modulepreload"> Vite adds for
 * a chunk failed, and fails the import() again without asking the network.
 * Fetching those files past the cache clears that. `reloadPage()` in
 * converter.ts does the same for the converter pages.
 *
 * EarlyFiles.astro writes this function into the page as text, because it has to
 * work when no script can be downloaded. So it can't use anything from outside
 * its own body.
 */
export function offerReload(widget: HTMLElement, message: string) {
  const LABEL = "Reload the page";

  async function reload(button: HTMLButtonElement) {
    const links = document.querySelectorAll<HTMLLinkElement>(
      'link[rel="modulepreload"]',
    );
    const urls = [location.pathname, ...[...links].map((l) => l.href)];
    button.disabled = true;
    button.textContent = "Reloading…";
    try {
      await Promise.all(
        urls.map(async (url) => {
          const response = await fetch(url, { cache: "reload" });
          await response.arrayBuffer();
        }),
      );
    } catch {
      // Still offline. Staying put beats the browser's own error page.
      button.disabled = false;
      button.textContent = "Still not connected. Try the reload again";
      button.focus();
      return;
    }
    location.reload();
  }

  widget.addEventListener("click", (e) => {
    const button = (e.target as Element).closest<HTMLButtonElement>(
      "button[data-reload]",
    );
    if (button) void reload(button);
  });

  // The message is always set as an element's whole text, so the button goes
  // away with it when the tool says something else.
  new MutationObserver((changes) => {
    for (const { addedNodes } of changes) {
      for (const node of addedNodes) {
        const at = node instanceof HTMLLIElement ? node.firstChild : node;
        if (!(at instanceof Text) || !at.data.startsWith(message)) continue;
        if (at.parentElement!.querySelector("[data-reload]")) continue;
        const button = document.createElement("button");
        button.type = "button";
        button.className = "btn-link";
        button.dataset.reload = "";
        button.textContent = LABEL;
        at.after(" ", button);
      }
    }
  }).observe(widget, { childList: true, subtree: true });
}
