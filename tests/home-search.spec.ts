// The homepage directory search.
//
// Everything here counts links a person can see. The first version of this
// search set `hidden` on the rows it filtered out, and `.tool-row { display:
// grid }` beat the attribute, so "number plate" matched one row and showed
// sixteen. A test that read the attribute would have passed.

import { expect, test, type Page } from "@playwright/test";

const search = (page: Page) => page.getByLabel("Search tools");
const status = (page: Page) => page.locator("[data-search-status]");

/** Names of the tools on screen, in order. */
const visibleTools = (page: Page) =>
  page
    .locator("[data-tool-row]:visible .tool-name")
    .evaluateAll((els) => els.map((el) => el.textContent!.trim()));

test.beforeEach(async ({ page }) => {
  await page.goto("/");
});

test("rows that don't match are really gone, and clearing brings them back", async ({
  page,
}) => {
  const all = await visibleTools(page);
  expect(all.length).toBeGreaterThan(5);
  const groups = await page.locator("[data-tool-group]:visible").count();

  await search(page).fill("number plate");
  const plates = await visibleTools(page);
  expect(plates).toContain("Blur a license plate");
  expect(plates.length).toBeLessThanOrEqual(2);
  await expect(page.locator("[data-tool-group]:visible")).toHaveCount(
    plates.length,
  );

  await search(page).fill("iphone photo");
  expect(await visibleTools(page)).toEqual(["HEIC to JPG", "HEIC to PNG"]);

  await search(page).fill("");
  expect(await visibleTools(page)).toEqual(all);
  await expect(page.locator("[data-tool-group]:visible")).toHaveCount(groups);
  await expect(status(page)).toBeEmpty();
});

test("everyday words find the right tool", async ({ page }) => {
  const cases: [string, string[]][] = [
    ["hide text", ["Redact a PDF", "Redact an image"]],
    ["docx", ["Redact in Word"]],
    ["Number-Plate!", ["Blur a license plate"]],
    ["  heic   JPEG ", ["HEIC to JPG"]],
    ["convert heic to jpg", ["HEIC to JPG"]],
    [".heic", ["HEIC to JPG", "HEIC to PNG"]],
    ["faces", ["Blur a face"]],
    ["black out", ["Redact a PDF", "Redact an image"]],
    ["e-signature", ["Sign a PDF"]],
    ["gps location", ["Remove photo metadata", "View photo metadata"]],
    ["winmail.dat", ["winmail.dat opener"]],
    ["unblur", ["Can blur be undone?"]],
    ["español", ["WebP a PNG"]],
    ["jpeg xl", ["What is JPEG XL?", "JXL to PNG"]],
    ["SSN", ["Redact a tax return"]],
  ];
  for (const [query, expected] of cases) {
    await search(page).fill(query);
    const shown = await visibleTools(page);
    for (const name of expected) {
      expect(shown, `“${query}” should offer ${name}`).toContain(name);
    }
    // A match for everything is no match at all.
    expect(shown.length, `“${query}” is too loose`).toBeLessThanOrEqual(16);
    await expect(status(page)).toHaveText(
      shown.length === 1
        ? "1 tool or guide matches"
        : `${shown.length} tools and guides match`,
    );
  }
});

test("closed groups open for a match and go back afterwards", async ({
  page,
}) => {
  const email = page.locator("#email");
  const more = page.locator("#convert details");
  await page.locator("#gif > summary").click();
  await expect(page.locator("#gif")).toHaveAttribute("open");
  await expect(email).not.toHaveAttribute("open");

  await search(page).fill("msg");
  await expect(email).toHaveAttribute("open");
  await expect(email.getByRole("link", { name: "MSG to PDF" })).toBeVisible();
  await expect(page.locator("#gif")).toBeHidden();

  await search(page).fill("avif to jpg");
  await expect(more.getByRole("link", { name: "AVIF to JPG" })).toBeVisible();

  // Only what was open before the search is open after it.
  await search(page).fill("");
  await expect(page.locator("#gif")).toHaveAttribute("open");
  await expect(email).not.toHaveAttribute("open");
  await expect(more).not.toHaveAttribute("open");
  await expect(email.locator("summary")).toBeVisible();
});

test("a typo is corrected out loud", async ({ page }) => {
  await search(page).fill("redcat");
  const shown = await visibleTools(page);
  expect(shown).toContain("Redact a PDF");
  expect(shown).toContain("Redact an image");
  await expect(status(page)).toHaveText(
    `Nothing matches “redcat”. Showing ${shown.length} for “redact”.`,
  );
  await expect(page.locator("[data-no-results]")).toBeHidden();
});

test("an unmatched search offers a way on, by keyboard", async ({
  page,
  browserName,
}) => {
  const tab = browserName === "webkit" ? "Alt+Tab" : "Tab";
  const query = '<img src=x onerror="1">qzqzqz';
  await search(page).fill(query);
  expect(await visibleTools(page)).toEqual([]);

  const empty = page.locator("[data-no-results]");
  await expect(empty).toBeVisible();
  await expect(status(page)).toHaveText(`Nothing matches “${query}”.`);
  await expect(page.locator(".tool-finder img")).toHaveCount(0);
  for (const [name, href] of [
    ["Redact a PDF", "/redact-pdf/"],
    ["Redact an image", "/redact-image/"],
    ["Redact in Word", "/redact-word-document/"],
  ]) {
    await expect(empty.getByRole("link", { name })).toHaveAttribute(
      "href",
      href,
    );
  }

  await search(page).press(tab);
  await expect(
    empty.getByRole("button", { name: "Clear search" }),
  ).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(search(page)).toBeFocused();
  await expect(search(page)).toHaveValue("");
  await expect(empty).toBeHidden();
  expect((await visibleTools(page)).length).toBeGreaterThan(5);
});
