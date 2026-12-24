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
    expect(await read(".howto-step h3")).toEqual(steps.map((s: any) => s.name));
    expect(await read(".howto-step p")).toEqual(steps.map((s: any) => s.text));

    const text = (await read("body")).join(" ");
    expect(text).not.toMatch(/offline|pixel-perfect|indistinguishable/i);
    if (native) expect(text).toContain("converting works without a connection");
    else expect(text).not.toMatch(/without a connection/i);
  });
}

/** Each tool with steps: its make button, and the button that saves the result. */
const TO: Record<string, string[]> = {
  JPG: ["heic", "webp", "avif", "jxl", "jfif", "svg", "tiff", "png"],
  PNG: ["heic", "webp", "avif", "jxl", "jfif", "svg", "tiff"],
  WebP: ["png", "jpg", "avif", "jfif"],
  AVIF: ["png", "jpg", "webp"],
  JXL: ["png", "jpg"],
};
const BUTTONS: Record<string, [make: string, save: string]> = {
  "webp-a-png": ["#convert-btn", "#download-all-btn"],
  "gif-compressor": ["#compress-btn", "#download-btn"],
  "resize-image": ["#convert-btn", "#download-all-btn"],
  "remove-exif": ["#convert-btn", "#download-all-btn"],
  "image-to-base64": ["#convert-btn", "#copy-btn"],
  "base64-to-image": ["#convert-btn", "#download-btn"],
};
for (const [to, froms] of Object.entries(TO))
  for (const from of froms)
    BUTTONS[`${from}-to-${to.toLowerCase()}`] =
      from === "tiff"
        ? ['[data-el="convert-btn"]', '[data-el="download-btn"]']
        : ["#convert-btn", "#download-all-btn"];

test("the steps name the buttons to press, as the buttons are labelled", async ({
  page,
}) => {
  for (const [name, buttons] of Object.entries(BUTTONS)) {
    await page.goto(`/${name}/`, { waitUntil: "domcontentloaded" });
    const steps = await page.locator(".howto-step").allTextContents();
    const text = steps.join(" ").replace(/\s+/g, " ");
    const verb = name === "webp-a-png" ? "Pulsa" : "Press|press";
    for (const button of buttons) {
      let label = (await page.locator(button).textContent())!.trim();
      // It says Download until it knows what it has made.
      if (name.startsWith("tiff")) label = label.replace(/^Download$/, `Download ${name.slice(8).toUpperCase()}`);
      expect(text, name).toMatch(new RegExp(`(?:${verb}) ${label}\\b`));
    }
    const [json] = await page
      .locator('script[type="application/ld+json"]')
      .allTextContents();
    const graph = JSON.parse(json)["@graph"];
    const howTo = graph.find((g: { "@type": string }) => g["@type"] === "HowTo");
    // Remove EXIF lays out other lists the same way.
    const shown = (await page.locator(".howto-step p").allTextContents()).map(
      (s) => s.replace(/\s+/g, " ").trim(),
    );
    for (const step of howTo.step) expect(shown, name).toContain(step.text);
  }
});
