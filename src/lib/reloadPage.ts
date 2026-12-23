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
 * Copied from reloadPage() in converter.ts on the converters branch. The two
 * should become one.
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
