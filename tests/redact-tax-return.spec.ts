// /redact-tax-return/ tells people to type their SSN into Find, because a
// filled Form 1040 prints nine bare digits that the automatic option leaves
// alone. So the thing to prove is that typing it works on a form filled the way
// the real one is: with live fields, and flattened. The engine itself is
// covered in redact-pdf.spec.ts and redact-pdf-find.spec.ts.

import { expect, test } from "@playwright/test";
import {
  TAX,
  TAX_RECTS,
  countTextItems,
  extractPageImages,
  makeTaxFormPdf,
} from "./fixtures";
import {
  downloadBytes,
  inset,
  openTool,
  sampleRect,
  watchOrigins,
} from "./helpers";

const PATH = "/redact-tax-return/";

for (const flatten of [false, true]) {
  test(`typed SSNs are blacked out on a ${flatten ? "flattened" : "fillable"} tax form`, async ({
    page,
    baseURL,
  }) => {
    const origins = watchOrigins(page, baseURL!);
    const urls: string[] = [];
    page.on("request", (r) => urls.push(r.url() + (r.postData() ?? "")));

    await openTool(page, PATH);
    await expect(page.locator("h1")).toHaveText(
      "How to redact your SSN from a tax return",
    );
    await page.locator('[data-el="file-input"]').setInputFiles({
      name: "2026-return.pdf",
      mimeType: "application/pdf",
      buffer: Buffer.from(await makeTaxFormPdf(flatten)),
    });
    await expect(page.locator('[data-panel="editor"]')).toBeVisible();
    await expect(page.locator('[data-find-kind="ssn"]')).toBeChecked();
    await expect(page.locator('[data-find-kind="bank"]')).not.toBeChecked();

    // One number after the other, as the steps say. The second search has to
    // keep the first one's box.
    const rows = page.locator('[data-el="find-list"] li');
    for (const [i, n] of [TAX.ssn, TAX.spouse].entries()) {
      await page.locator('[data-el="find-input"]').fill(n);
      await page.locator('[data-el="find-btn"]').click();
      await expect(rows).toHaveCount(i + 1);
    }

    await expect(page.locator('[data-el="apply-label"]')).toHaveText(
      "Redact return & download",
    );
    await page.locator('[data-el="apply-btn"]').click();
    await expect(page.locator('[data-panel="done"]')).toBeVisible();
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      page.locator('[data-el="download-btn"]').click(),
    ]);
    expect(download.suggestedFilename()).toBe("2026-return-redacted.pdf");
    const bytes = await downloadBytes(download);
    expect(await countTextItems(bytes)).toEqual([0]);

    const [img] = await extractPageImages(bytes);
    for (const key of ["ssn", "spouse"] as const) {
      // The middle of the field, where the digits are.
      const bar = await sampleRect(
        page,
        img,
        "image/jpeg",
        inset(TAX_RECTS[key], 0.35),
      );
      expect(bar.max, `${key} must be black`).toBeLessThan(24);
    }
    // The income is still there: light paper with dark figures on it.
    const income = await sampleRect(
      page,
      img,
      "image/jpeg",
      TAX_RECTS.income,
    );
    expect(income.mean).toBeGreaterThan(200);
    expect(income.min).toBeLessThan(120);

    // The page says what you type isn't sent or put in the address.
    const typed = new RegExp(
      [TAX.ssn, TAX.spouse].map((n) => n.replace(/-/g, "\\D?")).join("|"),
    );
    expect(page.url()).not.toMatch(typed);
    expect(urls.filter((u) => typed.test(u))).toEqual([]);
    origins.assertNoneOffOrigin();
  });
}

test("the visible FAQ and steps match the structured data", async ({
  page,
}) => {
  await page.goto(PATH);
  const graph = JSON.parse(
    (await page.locator('script[type="application/ld+json"]').textContent())!,
  )["@graph"] as { "@type": string; mainEntity?: unknown[]; step?: unknown[] }[];
  const faq = graph.find((g) => g["@type"] === "FAQPage")!;
  const howTo = graph.find((g) => g["@type"] === "HowTo")!;
  await expect(page.locator(".faq-item")).toHaveCount(faq.mainEntity!.length);
  await expect(page.locator(".howto-step")).toHaveCount(howTo.step!.length);
});
