// src/data/tools.ts is the only list of what the site offers. These checks keep
// it complete, and keep the two places that read it honest.

import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { groups, tools } from "../src/data/tools";

/** Pages that are deliberately not in the catalogue. */
const NOT_LISTED: Record<string, string> = {
  index: "the directory itself",
  "404": "the error page",
  about: "about the site; linked from the footer",
  "privacy-policy": "about the site; linked from the footer",
};

const pages = readdirSync(
  fileURLToPath(new URL("../src/pages/", import.meta.url)),
)
  .filter((f) => f.endsWith(".astro"))
  .map((f) => f.replace(/\.astro$/, ""));
const ids = tools.map((t) => t.id);

test("every page has one record, and every record has a page", () => {
  expect(new Set(ids).size).toBe(ids.length);
  expect([...ids, ...Object.keys(NOT_LISTED)].sort()).toEqual(pages.sort());
});

test("records only point at records that exist", () => {
  for (const t of tools) {
    expect(groups.map((g) => g.id)).toContain(t.group);
    expect(t.related, t.id).not.toContain(t.id);
    for (const id of t.related) expect(ids, `${t.id} → ${id}`).toContain(id);
    if (t.locale !== "en") expect(ids).toContain(t.translationOf);
  }
});

test("the directory and the footer each link to every record, and every link works", async ({
  page,
  request,
}) => {
  await page.goto("/");
  const hrefs = (scope: string) =>
    page
      .locator(`${scope} a[href]`)
      .evaluateAll((els) => els.map((el) => el.getAttribute("href")!));
  const directory = await hrefs(".groups");
  const footer = await hrefs("footer");

  // Nothing twice, nothing extra: the suggestion email is not a tool.
  expect([...directory].sort()).toEqual(tools.map((t) => t.href).sort());
  for (const t of tools) expect(footer).toContain(t.href);

  const internal = [...new Set([...directory, ...footer])].filter((h) =>
    h.startsWith("/"),
  );
  for (const href of internal) {
    const [path, hash] = href.split("#");
    expect((await request.get(path || "/")).status(), href).toBe(200);
    if (hash) await expect(page.locator(`#${hash}`), href).toHaveCount(1);
  }
});
