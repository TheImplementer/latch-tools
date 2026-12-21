// /subject-access-request-redaction/ is a guide wrapped around the PDF
// redaction engine. What is worth proving here is that the page is wired to
// that engine with its own defaults: a document dropped on it comes out with
// the covered text destroyed, and Find starts on the details a SAR response
// most often needs gone. The engine itself is covered in redact-pdf.spec.ts.

import { expect, test } from "@playwright/test";
import { SECRET, SECRET_RECT, extractText, makeTextPdf } from "./fixtures";
import { downloadBytes, dragBox, openTool, watchOrigins } from "./helpers";

const PATH = "/subject-access-request-redaction/";

test("a document redacted on the SAR page loses the covered text", async ({
  page,
  baseURL,
}) => {
  const origins = watchOrigins(page, baseURL!);

  // The fixture has to contain the secret, or the check below would pass
  // against a tool that did nothing.
  const source = await makeTextPdf(1);
  expect((await extractText(source))[0]).toContain(SECRET);

  await openTool(page, PATH);
  await expect(page.locator("h1")).toHaveText(
    "How to redact a subject access request response",
  );

  await page.locator('[data-el="file-input"]').setInputFiles({
    name: "email-thread.pdf",
    mimeType: "application/pdf",
    buffer: Buffer.from(source),
  });
  await expect(page.locator('[data-panel="editor"]')).toBeVisible();

  // Find starts on other people's contact details, not on bank numbers.
  for (const [kind, on] of [
    ["email", true],
    ["phone", true],
    ["bank", false],
    ["card", false],
  ] as const) {
    const box = page.locator(`[data-find-kind="${kind}"]`);
    if (on) await expect(box).toBeChecked();
    else await expect(box).not.toBeChecked();
  }

  await dragBox(page, page.locator('[data-el="stage"]'), SECRET_RECT);
  await expect(page.locator('[data-el="apply-label"]')).toHaveText(
    "Redact document & download",
  );
  await page.locator('[data-el="apply-btn"]').click();
  await expect(page.locator('[data-panel="done"]')).toBeVisible();
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.locator('[data-el="download-btn"]').click(),
  ]);
  expect(download.suggestedFilename()).toBe("email-thread-redacted.pdf");

  // Nothing readable is left: the page is an image now.
  const text = (await extractText(await downloadBytes(download))).join(" ");
  expect(text).not.toContain(SECRET);
  expect(text.trim()).toBe("");

  origins.assertNoneOffOrigin();
});

test("the visible FAQ and steps match the structured data", async ({ page }) => {
  await page.goto(PATH);
  const graph = JSON.parse(
    (await page.locator('script[type="application/ld+json"]').textContent())!,
  )["@graph"] as { "@type": string; mainEntity?: unknown[]; step?: unknown[] }[];
  const faq = graph.find((g) => g["@type"] === "FAQPage")!;
  const howTo = graph.find((g) => g["@type"] === "HowTo")!;
  await expect(page.locator(".faq-item")).toHaveCount(faq.mainEntity!.length);
  await expect(page.locator(".howto-step")).toHaveCount(howTo.step!.length);
});
