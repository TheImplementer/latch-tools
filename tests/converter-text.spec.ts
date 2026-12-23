// What the browser-only converters say about themselves: the structured data
// repeats the visible text, and nothing promises more than the tools do. What
// works without a connection is tried out in native-converters.spec.ts.

import { expect, test } from "@playwright/test";

/** True where one conversion works with no connection, false where it can't. */
const PAGES = {
  "png-to-jpg": true,
  "webp-to-jpg": true,
  "webp-to-png": true,
  "jfif-to-png": true,
  "png-to-webp": false,
  "jpg-to-webp": false,
  "avif-to-webp": false,
  "jfif-to-webp": false,
};

for (const [name, native] of Object.entries(PAGES)) {
  test(`/${name}/ says the same thing to people and to search engines`, async ({
    page,
  }) => {
    const read = async (selector: string) =>
      (await page.locator(selector).allTextContents()).map((s) =>
        s.replace(/\s+/g, " ").trim(),
      );
    await page.goto(`/${name}/`, { waitUntil: "domcontentloaded" });
    const [json] = await page
      .locator('script[type="application/ld+json"]')
      .allTextContents();
    const graph = JSON.parse(json)["@graph"];
    const part = (type: string) =>
      graph.find((g: { "@type": string }) => g["@type"] === type);

    const faq = part("FAQPage").mainEntity;
    const answers = await read(".faq-a");
    expect(answers.length).toBeGreaterThan(3);
    expect(answers).toEqual(faq.map((q: any) => q.acceptedAnswer.text));
    expect(await read(".faq-q")).toEqual(faq.map((q: any) => q.name));
    const steps = part("HowTo").step;
    expect(await read(".howto-step h4")).toEqual(steps.map((s: any) => s.name));
    expect(await read(".howto-step p")).toEqual(steps.map((s: any) => s.text));

    const text = (await read("body")).join(" ");
    expect(text).not.toMatch(/offline|pixel-perfect|indistinguishable/i);
    if (native) expect(text).toContain("converting works without a connection");
    else expect(text).not.toMatch(/without a connection/i);
  });
}
