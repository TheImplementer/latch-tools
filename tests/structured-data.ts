// The FAQ and HowTo that search engines read must say what the page says.

import { expect, type Page } from "@playwright/test";

const squash = (s: string) => s.replace(/\s+/g, " ").trim();

export async function expectStructuredDataMatches(page: Page) {
  const read = async (selector: string) =>
    (await page.locator(selector).allTextContents()).map(squash);
  const graph = (
    await page.locator('script[type="application/ld+json"]').allTextContents()
  ).flatMap((t) => JSON.parse(t)["@graph"]) as Record<string, any>[];
  const faq = graph.find((g) => g["@type"] === "FAQPage")!.mainEntity as any[];
  const steps = graph.find((g) => g["@type"] === "HowTo")!.step as any[];

  expect(faq.length).toBeGreaterThan(0);
  expect(await read(".faq-q")).toEqual(faq.map((f) => f.name));
  expect(await read(".faq-a")).toEqual(faq.map((f) => f.acceptedAnswer.text));
  expect(steps.length).toBeGreaterThan(0);
  expect(await read(".howto-step h3")).toEqual(steps.map((s) => s.name));
  expect(await read(".howto-step p")).toEqual(steps.map((s) => s.text));
}
