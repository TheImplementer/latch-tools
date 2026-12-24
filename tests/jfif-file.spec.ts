// /jfif-file/ explains the format and has no tool on it. What can break is the
// wiring: its links to the three converters, and the FAQ, which is rendered
// once for people and once as structured data.

import { expect, test } from "@playwright/test";
import { watchOrigins } from "./helpers";

const PATH = "/jfif-file/";

test("the page loads, links to every converter and stays on this origin", async ({
  page,
  baseURL,
}) => {
  const origins = watchOrigins(page, baseURL!);

  const res = await page.goto(PATH, { waitUntil: "networkidle" });
  expect(res?.status()).toBe(200);
  await expect(page).toHaveTitle(
    "What Is a JFIF File? How to Open or Convert .jfif · Latch Tools",
  );
  await expect(page.locator("h1")).toHaveCount(1);
  await expect(page.locator("h1")).toHaveText("What is a JFIF file?");

  // Scoped to main, so the footer's links can't stand in for the page's own.
  for (const href of ["/jfif-to-jpg/", "/jfif-to-png/", "/jfif-to-webp/"]) {
    await expect(
      page.locator(`main a.hub-card[href="${href}"]`),
    ).toBeVisible();
    expect((await page.request.get(href)).status()).toBe(200);
  }

  // Every internal link in the page's own content ends with a slash.
  const hrefs = await page
    .locator('main a[href^="/"]')
    .evaluateAll((links) => links.map((a) => a.getAttribute("href")!));
  expect(hrefs.filter((href) => !href.split("#")[0].endsWith("/"))).toEqual([]);

  origins.assertNoneOffOrigin();
});

test("the visible FAQ matches the structured data", async ({ page }) => {
  await page.goto(PATH);
  const graph = JSON.parse(
    (await page.locator('script[type="application/ld+json"]').textContent())!,
  )["@graph"] as { "@type": string; mainEntity?: { name: string }[] }[];
  const faq = graph.find((g) => g["@type"] === "FAQPage")!;
  const items = page.locator(".faq-item");

  expect(faq.mainEntity!.length).toBeGreaterThan(0);
  await expect(items).toHaveCount(faq.mainEntity!.length);
  await expect(items.locator(".faq-q")).toHaveText(
    faq.mainEntity!.map((q) => q.name),
  );
  await expect(items.first().locator(".faq-a")).toBeVisible();
});
