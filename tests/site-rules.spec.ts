// Two promises that are easy to break by accident on a new page:
// - a tool says how much it can take before anyone picks a file;
// - no page asks another company's server for a script, a frame or an image.
//   (Cloudflare adds its analytics script when it serves the live site. It isn't
//   in the build, and the privacy policy describes it.)

import { expect, test } from "@playwright/test";
import { tools } from "../src/data/tools";

const paths = ["/", "/about/", "/privacy-policy/", ...tools.map((t) => `/${t.id}/`)];

test("every tool states its size limit before a file is chosen", async ({ page }) => {
  let checked = 0;
  for (const path of paths) {
    await page.goto(path, { waitUntil: "domcontentloaded" });
    if (!(await page.locator('main input[type="file"]').count())) continue;
    const limit = page.getByText(/\d\s?(MB|GB)\b/).filter({ visible: true });
    await expect(limit.first(), path).toBeVisible();
    checked++;
  }
  expect(checked, "pages with a file picker").toBeGreaterThan(40);
});

test("no page loads anything from another site", async ({ request, baseURL }) => {
  const own = [new URL(baseURL!).host, "latchtools.com"];
  for (const path of paths) {
    const html = await (await request.get(path)).text();
    const loaded = [
      ...html.matchAll(/<(?:script|iframe|img|source|embed)\b[^>]*?\ssrc="([^"]+)"/gi),
      ...html.matchAll(/<link\b[^>]*rel="(?:stylesheet|preload|modulepreload|preconnect)"[^>]*href="([^"]+)"/gi),
    ].map((m) => new URL(m[1], baseURL).host || own[0]);
    expect(loaded.filter((host) => !own.includes(host)), path).toEqual([]);
  }
});
