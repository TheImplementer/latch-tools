// /rpmsg-file/ is a guide with no tool on it. What can break is the wiring: its
// links, and the FAQ, which is rendered once for people and once as data.

import { expect, test } from "@playwright/test";
import { watchOrigins } from "./helpers";

const PATH = "/rpmsg-file/";

test("the page loads, its links work, and it stays on this origin", async ({ page, baseURL }) => {
  const origins = watchOrigins(page, baseURL!);
  const res = await page.goto(PATH, { waitUntil: "networkidle" });
  expect(res?.status()).toBe(200);
  await expect(page).toHaveTitle("How to Open an RPMSG File (message.rpmsg) · Latch Tools");
  await expect(page.locator("h1")).toHaveText("How to open an RPMSG file");

  const hrefs = await page
    .locator('main a[href^="/"]')
    .evaluateAll((links) => links.map((a) => a.getAttribute("href")!));
  for (const href of ["/winmail-dat-opener/", "/msg-to-pdf/", "/eml-to-pdf/"])
    expect(hrefs).toContain(href);
  for (const href of new Set(hrefs)) {
    expect(href.split("#")[0]).toMatch(/\/$/);
    expect((await page.request.get(href)).status(), href).toBe(200);
  }
  origins.assertNoneOffOrigin();
});

test("the visible FAQ matches the structured data", async ({ page }) => {
  await page.goto(PATH);
  const graph = JSON.parse(
    (await page.locator('script[type="application/ld+json"]').textContent())!,
  )["@graph"] as { "@type": string; mainEntity?: { name: string }[] }[];
  const faq = graph.find((g) => g["@type"] === "FAQPage")!;
  await expect(page.locator(".faq-item .faq-q")).toHaveText(faq.mainEntity!.map((q) => q.name));
});
