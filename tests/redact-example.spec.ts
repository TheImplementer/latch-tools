// The made-up statement that /redact-pdf/ and /redact-bank-statement/ offer to
// anyone who would rather not start with a document of their own.

import { expect, test, type Page } from "@playwright/test";
import { countTextItems, extractPageImages, extractText } from "./fixtures";
import {
  createCopy,
  downloadBytes,
  dragBox,
  openTool,
  sampleRect,
  watchOrigins,
} from "./helpers";
import { ibanValid, luhn } from "../src/lib/findPatterns";

const PAGES = ["/redact-pdf/", "/redact-bank-statement/"];
const NAME = "Robin Sample";
/** The picture of the slip on page 2, and the two lines written on it. */
const SLIP = { x: 0.3, y: 0.39, w: 0.4, h: 0.14 };

const el = (page: Page, name: string) => page.locator(`[data-el="${name}"]`);
const panel = (page: Page, name: string) =>
  page.locator(`[data-panel="${name}"]`);
const start = (page: Page) =>
  page.getByRole("button", { name: "Try it with a made-up statement" });

/** The file as it goes into the tool. */
async function openExample(page: Page): Promise<Uint8Array> {
  await page.evaluate(() => {
    const real = File.prototype.arrayBuffer;
    const w = window as unknown as { opened: number[] };
    File.prototype.arrayBuffer = async function (this: File) {
      const bytes = await real.call(this);
      w.opened = Array.from(new Uint8Array(bytes));
      return bytes;
    };
  });
  await start(page).click();
  await expect(panel(page, "editor")).toBeVisible();
  return Uint8Array.from(
    await page.evaluate(
      () => (window as unknown as { opened: number[] }).opened,
    ),
  );
}

for (const path of PAGES) {
  test(`${path}: nothing is loaded for the example until it is asked for, and nothing is sent`, async ({
    page,
    baseURL,
  }) => {
    const origins = watchOrigins(page, baseURL!);
    const large: string[] = [];
    page.on("response", async (r) => {
      const size = Number((await r.allHeaders())["content-length"] ?? 0);
      const body = size || (await r.body().catch(() => "")).length;
      if (body > 100_000) large.push(r.url());
    });
    const asked: { url: string; method: string; body: string | null }[] = [];
    // The context's, so that what the workers ask for counts too.
    page
      .context()
      .on("request", (r) =>
        asked.push({ url: r.url(), method: r.method(), body: r.postData() }),
      );
    let picker = 0;
    page.on("filechooser", () => picker++);
    await openTool(page, path);
    await page.waitForLoadState("networkidle");
    await start(page).hover();
    await start(page).focus();
    await page.waitForTimeout(300);
    // The libraries are 430 KB and up. Nothing else here comes near that.
    expect(large).toEqual([]);
    const later = /exampleStatement|worker|\/pdfjs\//;
    expect(asked.map((a) => a.url).filter((u) => later.test(u))).toEqual([]);

    const before = asked.length;
    await openExample(page);
    const after = asked.slice(before);
    expect(after.some((a) => /exampleStatement/.test(a.url))).toBe(true);
    // Which shows that the test would have seen them.
    await expect
      .poll(() => large.filter((u) => /\.js$/.test(u)).length)
      .toBeGreaterThan(1);
    await el(page, "find-input").fill(NAME);
    await el(page, "find-btn").click();
    await expect(
      page.locator('[data-el="find-list"] li').first(),
    ).toBeVisible();
    await createCopy(page);
    await expect(panel(page, "done")).toBeVisible();

    for (const { url, method, body } of asked) {
      expect(method, url).toBe("GET");
      expect(body, url).toBeNull();
      expect(url).not.toContain("?");
      expect(url).not.toMatch(/robin|12345678|4111|statement\.pdf/i);
    }
    origins.assertNoneOffOrigin();
    expect(picker, "the file picker stayed shut").toBe(0);
  });

  for (const options of [
    { viewport: { width: 1366, height: 850 } },
    { viewport: { width: 390, height: 844 }, hasTouch: true },
  ]) {
    test(`${path}: the example leaves Browse where it was at ${options.viewport.width}px`, async ({
      browser,
    }) => {
      const context = await browser.newContext({
        ...options,
        isMobile: !!options.hasTouch,
      });
      const page = await context.newPage();
      await openTool(page, path);
      const box = async (name: string) => (await el(page, name).boundingBox())!;
      const hint = (await page.locator(".dz-hint").boundingBox())!;
      expect(hint.y + hint.height).toBeLessThanOrEqual(600);
      const [browse, example] = [
        await box("browse-btn"),
        await box("example-btn"),
      ];
      expect(example.y).toBeGreaterThan(hint.y + hint.height);
      expect(browse.y).toBeLessThan(hint.y);
      if (options.hasTouch) expect(example.height).toBeGreaterThanOrEqual(44);
      // It has no fill or edge of its own, and Browse does.
      const fill = (name: string) =>
        el(page, name).evaluate((b) => getComputedStyle(b).backgroundColor);
      expect(await fill("example-btn")).toBe("rgba(0, 0, 0, 0)");
      expect(await fill("browse-btn")).not.toBe("rgba(0, 0, 0, 0)");
      await context.close();
    });
  }
}

test("the example is plainly fake on every page, and search finds page 1 but not the picture", async ({
  page,
}) => {
  await openTool(page, "/redact-bank-statement/");
  await expect(el(page, "example-note")).toBeHidden();
  const bytes = await openExample(page);
  await expect(el(page, "example-note")).toBeVisible();
  await expect(el(page, "example-note")).toContainText("This is an example");
  await expect(el(page, "example-note")).toContainText(NAME);
  await expect(el(page, "widget-title")).toHaveText("Page 1 of 2");

  const text = await extractText(bytes);
  expect(text).toHaveLength(2);
  for (const t of text) expect(t).toContain("EXAMPLE. Every detail");
  // The dates are fixed, so the file doesn't say when it was made.
  expect(text.join(" ")).not.toContain(String(new Date().getFullYear()));
  // Page 2 says nothing about whose it is, as far as search can tell.
  expect(text[1]).not.toMatch(/robin|12345678/i);
  expect(text[1].length).toBeGreaterThan(100);
  const iban = /GB\d\d XXXX [\d ]+/.exec(text[0])![0].trim();
  expect(ibanValid(iban)).toBe(true);
  expect(luhn("4111 1111 1111 1111")).toBe(true);

  for (const kind of await page.locator("[data-find-kind]").all())
    await kind.check();
  await el(page, "find-input").fill(NAME);
  await el(page, "find-btn").click();
  const list = el(page, "find-list");
  for (const s of [
    NAME,
    "00-00-00",
    "12345678",
    iban,
    "4111 1111 1111 1111",
    "robin.sample@example.com",
    "01632 960123",
  ])
    await expect(list).toContainText(s);
  await expect(list).not.toContainText(/pages? (1 and )?2/);
  await expect(page.locator('[data-thumb="0"] .strip-badge')).toBeVisible();
  await expect(page.locator('[data-thumb="1"] .strip-badge')).toHaveCount(0);

  // The review points at page 2, where there is still a name to cover.
  await el(page, "apply-btn").click();
  const bare = page.locator(".review-group", {
    hasText: "1 page without boxes",
  });
  await bare.getByRole("button").click();
  await expect(el(page, "widget-title")).toHaveText("Page 2 of 2");
  await expect(el(page, "example-note")).toBeVisible();
  await dragBox(page, el(page, "stage"), SLIP);
  await createCopy(page);
  await expect(panel(page, "done")).toBeVisible();
  await expect(el(page, "done-check")).toContainText("none has text");
  const [d] = await Promise.all([
    page.waitForEvent("download"),
    el(page, "download-btn").click(),
  ]);
  expect(d.suggestedFilename()).toBe("example-statement-redacted.pdf");
  const out = await downloadBytes(d);
  expect(await countTextItems(out)).toEqual([0, 0]);
  const [, second] = await extractPageImages(out);
  const inside = { x: 0.32, y: 0.41, w: 0.36, h: 0.1 };
  expect(
    (await sampleRect(page, second, "image/jpeg", inside)).max,
  ).toBeLessThan(24);
});

test("Do another goes back to the normal start, and the next file isn't called an example", async ({
  page,
}) => {
  await openTool(page, "/redact-bank-statement/");
  const bytes = await openExample(page);
  await el(page, "find-btn").click();
  await expect(page.locator('[data-el="find-list"] li').first()).toBeVisible();
  await createCopy(page);
  await expect(panel(page, "done")).toBeVisible();
  await page.getByRole("button", { name: "Do another" }).click();
  await expect(panel(page, "drop")).toBeVisible();
  await expect(el(page, "widget-title")).toHaveText("Redact your statement");
  await expect(el(page, "browse-btn")).toBeFocused();

  await el(page, "file-input").setInputFiles({
    name: "mine.pdf",
    mimeType: "application/pdf",
    buffer: Buffer.from(bytes),
  });
  await expect(panel(page, "editor")).toBeVisible();
  await expect(el(page, "example-note")).toBeHidden();

  // And it can be asked for again.
  await page.getByRole("button", { name: "Start over" }).click();
  await start(page).press("Enter");
  await expect(el(page, "example-note")).toBeVisible();
});

test("without a connection the example says so, and the reload is offered", async ({
  page,
}) => {
  await openTool(page, "/redact-pdf/");
  await page.route(/exampleStatement/, (r) => r.abort());
  await start(page).click();
  await expect(el(page, "err-title")).toHaveText(
    "Part of this tool didn't load",
  );
  await expect(el(page, "err-message")).toContainText("The example is made by");
  await expect(
    page.getByRole("button", { name: "Reload the page" }),
  ).toHaveCount(1);
});

test("the other PDF redaction pages don't offer it", async ({ page }) => {
  for (const path of ["/redact-tax-return/", "/redact-outlook-email/"]) {
    await openTool(page, path);
    await expect(start(page)).toHaveCount(0);
  }
});
