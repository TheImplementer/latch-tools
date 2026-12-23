// With scripts off, nothing on the site can open a file. People should be told
// why, once, and still be able to read and to reach every page.

import { expect, test } from "@playwright/test";

test.use({ javaScriptEnabled: false });

for (const [path, text] of [
  ["/", "JavaScript is off"],
  ["/redact-pdf/", "JavaScript is off"],
  ["/heic-to-jpg/", "JavaScript is off"],
  ["/webp-a-png/", "JavaScript está desactivado"],
] as const) {
  test(`${path} says why the tools don't work`, async ({ page }) => {
    await page.goto(path);
    const note = page.locator(".noscript");
    await expect(note).toBeVisible();
    await expect(note).toContainText(text);
  });
}

test("a guide has nothing to run, so it doesn't mention it", async ({
  page,
}) => {
  await page.goto("/unredact-pdf/");
  await expect(page.locator("h1")).toBeVisible();
  await expect(page.locator(".noscript")).toBeHidden();
});

test("the header links are there on a phone without the menu button", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/redact-pdf/");
  await expect(page.locator(".nav-toggle")).toBeHidden();
  await expect(
    page.locator(".hdr").getByRole("link", { name: "All tools" }),
  ).toBeVisible();
  // In the flow, not over the page.
  const header = (await page.locator(".hdr").boundingBox())!;
  const h1 = (await page.locator("h1").boundingBox())!;
  expect(h1.y).toBeGreaterThanOrEqual(header.y + header.height);
});

test("the directory works as plain links, without a dead search box", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.getByLabel("Search tools")).toBeHidden();
  await page.locator('.tool-finder a[href="/redact-pdf/"]').first().click();
  await expect(page).toHaveURL(/\/redact-pdf\/$/);
  // Closed groups are native disclosures, so they open without a script.
  await page.goto("/");
  await page.locator("#guides > summary").click();
  await page.locator('#guides a[href="/jpeg-xl/"]').click();
  await expect(page).toHaveURL(/\/jpeg-xl\/$/);
});
