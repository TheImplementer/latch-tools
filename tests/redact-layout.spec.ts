// Reaching things in the redaction editor: the main button beside a long list
// of results and on a phone, and the one control that chooses a file.

import { expect, test, type Page } from "@playwright/test";
import { DISPLACED_RECTS, makeDisplacedPdf } from "./fixtures";
import { dragBox, openTool } from "./helpers";

const el = (page: Page, name: string) => page.locator(`[data-el="${name}"]`);
const panel = (page: Page, name: string) =>
  page.locator(`[data-panel="${name}"]`);

/** Two pages with 24 different email addresses on each. */
async function makeDirectoryPdf(): Promise<Uint8Array> {
  const { PDFDocument, StandardFonts } = await import("pdf-lib");
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let p = 0; p < 2; p++) {
    const page = doc.addPage([595, 842]);
    for (let i = 0; i < 24; i++)
      page.drawText(`person${p * 24 + i}@example.com`, {
        x: 60,
        y: 780 - i * 28,
        size: 11,
        font,
      });
  }
  return doc.save();
}

async function open(page: Page, bytes: Uint8Array) {
  await openTool(page, "/redact-pdf/");
  await el(page, "file-input").setInputFiles({
    name: "directory.pdf",
    mimeType: "application/pdf",
    buffer: Buffer.from(bytes),
  });
  await expect(panel(page, "editor")).toBeVisible();
}
async function findEmails(page: Page) {
  await page.locator('[data-find-kind="email"]').check();
  await el(page, "find-btn").click();
  await expect(page.locator('[data-el="find-list"] li')).toHaveCount(48);
}
/** Can it be pressed where it is, without scrolling? */
const onTop = (page: Page, name: string) =>
  el(page, name).evaluate((b) => {
    const r = b.getBoundingClientRect();
    return b.contains(
      document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2),
    );
  });

test("a long list of results leaves the paper and the main button on screen", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1366, height: 850 });
  await open(page, await makeDirectoryPdf());
  expect(await onTop(page, "apply-btn")).toBe(true);
  await findEmails(page);
  await el(page, "find-list").locator("li").last().scrollIntoViewIfNeeded();
  await expect(el(page, "apply-btn")).toBeInViewport({ ratio: 1 });
  expect(await onTop(page, "apply-btn")).toBe(true);
  expect(await onTop(page, "stage")).toBe(true);
  expect(
    (await el(page, "find-list").boundingBox())!.height,
  ).toBeLessThanOrEqual(300);

  const over = page.getByRole("button", { name: "Start over" });
  await over.click();
  await expect(panel(page, "drop")).toBeVisible();
});

test("on a phone nothing in the editor ends up under the main button", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page, await makeDirectoryPdf());
  // From the start, with the paper in view.
  expect(await onTop(page, "stage")).toBe(true);
  expect(await onTop(page, "apply-btn")).toBe(true);
  await findEmails(page);
  await page.getByText("Place a box without dragging").click();

  const covered = await panel(page, "editor").evaluate(async (root) => {
    const bad: string[] = [];
    for (const c of root.querySelectorAll<HTMLElement>(
      "button, input, select, a, summary",
    )) {
      if (!c.offsetParent || (c as HTMLButtonElement).disabled) continue;
      if (c.dataset.el === "apply-btn") continue;
      window.scrollTo(0, 0);
      c.focus();
      // WebKit scrolls to it in the next frame.
      for (let i = 0; i < 2; i++)
        await new Promise((done) => requestAnimationFrame(done));
      const r = c.getBoundingClientRect();
      const x = Math.min(Math.max(r.x + r.width / 2, 1), innerWidth - 1);
      const hit = document.elementFromPoint(x, r.bottom - 2);
      const name =
        c.getAttribute("aria-label") ||
        c.textContent!.trim() ||
        c.outerHTML.slice(0, 80);
      if (hit?.closest(".redact-actions, .hdr") || r.bottom > innerHeight)
        bad.push(`${name}: ${Math.round(r.top)} to ${Math.round(r.bottom)}`);
    }
    return bad;
  });
  expect(covered).toEqual([]);

  // Start over is there, but nowhere near the thumb on the main button.
  const over = page.getByRole("button", { name: "Start over" });
  await expect(page.locator(".redact-actions button")).toHaveCount(1);
  expect((await over.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await over.click();
  await expect(panel(page, "drop")).toBeVisible();
});

test("nothing makes a phone's page scroll sideways", async ({ page }) => {
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 700 });
    await open(page, await makeDisplacedPdf());
    await dragBox(page, el(page, "stage"), DISPLACED_RECTS.name1);
    const wide = () =>
      page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
    expect(await wide(), `editor at ${width}`).toBeLessThanOrEqual(0);
    await el(page, "apply-btn").click();
    await expect(panel(page, "review")).toBeVisible();
    expect(await wide(), `review at ${width}`).toBeLessThanOrEqual(0);
    await el(page, "review-create").click();
    await expect(panel(page, "done")).toBeVisible();
    expect(await wide(), `done at ${width}`).toBeLessThanOrEqual(0);
  }
});

test.describe("with a keyboard on the screen", () => {
  test.use({
    isMobile: true,
    hasTouch: true,
    viewport: { width: 390, height: 844 },
  });

  test("the main button gets out of the way while typing", async ({ page }) => {
    await open(page, await makeDirectoryPdf());
    test.skip(
      !(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)),
      "this engine can't pretend to have a touch screen",
    );
    const bar = page.locator(".redact-actions");
    await expect(bar).toHaveCSS("position", "sticky");
    await el(page, "find-input").focus();
    await expect(bar).toHaveCSS("position", "static");
    await el(page, "find-input").blur();
    await expect(bar).toHaveCSS("position", "sticky");
  });
});

for (const path of ["/redact-pdf/", "/redact-image/"]) {
  test(`${path} has one control for choosing a file`, async ({ page }) => {
    await openTool(page, path);
    const zone = page.locator(".dropzone");
    await expect(zone).not.toHaveAttribute("role");
    await expect(zone).not.toHaveAttribute("tabindex");
    // The example is made here, so its button isn't another way to choose one.
    const example = page.locator('[data-el="example-btn"]');
    await expect(example).toHaveCount(path === "/redact-pdf/" ? 1 : 0);
    const buttons = zone.locator('button:not([data-el="example-btn"])');
    await expect(buttons).toHaveCount(1);
    await expect(buttons).toHaveAccessibleDescription(/^Accepts /);

    let choosers = 0;
    page.on("filechooser", () => choosers++);
    await buttons.focus();
    await Promise.all([
      page.waitForEvent("filechooser"),
      page.keyboard.press("Enter"),
    ]);
    // The space round the button still opens it for a mouse.
    await Promise.all([
      page.waitForEvent("filechooser"),
      zone.click({ position: { x: 8, y: 8 } }),
    ]);
    await page.waitForTimeout(200);
    expect(choosers).toBe(2);
    // Progress has a name and a value to read out.
    const bar = page.locator('[data-el="proc-bar"]');
    await expect(bar).toHaveAttribute("role", "progressbar");
    await expect(bar).toHaveAttribute("aria-labelledby", "redact-proc-title");
    await expect(page.locator("#redact-proc-title")).toHaveCount(1);
  });
}

test("headings don't skip a level in any state of the tool", async ({
  page,
}) => {
  const skips = () =>
    page.evaluate(() => {
      const bad: string[] = [];
      let last = 1; // the page's own heading, above the tool
      for (const h of document.querySelectorAll<HTMLElement>(
        ".redact-widget :is(h1, h2, h3, h4, h5, h6)",
      )) {
        if (!h.offsetParent) continue;
        const level = Number(h.tagName[1]);
        if (level > last + 1) bad.push(`${h.tagName} ${h.textContent}`);
        last = level;
      }
      return bad;
    });
  await open(page, await makeDisplacedPdf());
  expect(await skips()).toEqual([]);
  await dragBox(page, el(page, "stage"), DISPLACED_RECTS.name1);
  await el(page, "apply-btn").click();
  await expect(panel(page, "review")).toBeVisible();
  expect(await skips()).toEqual([]);
  await el(page, "review-create").click();
  await expect(panel(page, "done")).toBeVisible();
  expect(await skips()).toEqual([]);
});

test("beside the paper, the hint keeps clear of what scrolls under it, and the quality can be read", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1366, height: 850 });
  await open(page, await makeDirectoryPdf());
  await findEmails(page);
  const side = page.locator(".redact-side-scroll");
  await side.evaluate((s) => s.scrollTo(0, 150));
  const { gap, edge } = await side.evaluate((s) => {
    const text = document.createRange();
    text.selectNodeContents(document.querySelector('[data-el="editor-hint"]')!);
    return {
      gap: s.getBoundingClientRect().top - text.getBoundingClientRect().bottom,
      edge: getComputedStyle(s).borderTopWidth,
    };
  });
  expect(gap).toBeGreaterThanOrEqual(8);
  expect(edge).toBe("1px");

  // A menu cuts its label off without saying so. Leave room for the arrow.
  const spare = await el(page, "quality").evaluate((s: HTMLSelectElement) => {
    const css = getComputedStyle(s);
    const ctx = document.createElement("canvas").getContext("2d")!;
    ctx.font = `${css.fontWeight} ${css.fontSize} ${css.fontFamily}`;
    const widest = Math.max(...[...s.options].map((o) => ctx.measureText(o.text).width));
    return s.clientWidth - parseFloat(css.paddingLeft) * 2 - widest;
  });
  expect(spare).toBeGreaterThan(24);
});

test("on a phone everything in the search panel is big enough for a thumb", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page, await makeDirectoryPdf());
  await findEmails(page);
  await expect(el(page, "find-clear")).toBeVisible();
  const targets = await page.locator('[data-el="find-list"]').evaluate((list) => {
    const panel = list.closest(".find")!;
    // One result is enough: the rows are all alike.
    const rows = [...list.children].slice(1);
    return [...panel.querySelectorAll("button, .find-input, .find-kind")]
      .filter((e) => !rows.some((row) => row.contains(e)))
      .filter((e) => e.checkVisibility())
      .map((e) => {
        const { width, height } = e.getBoundingClientRect();
        return { what: e.outerHTML.slice(0, 80), width, height };
      });
  });
  // The field, the kinds, the search, a result's own buttons, and remove all.
  expect(targets.length).toBeGreaterThan(8);
  for (const { what, width, height } of targets) {
    expect(height, what).toBeGreaterThanOrEqual(44);
    expect(width, what).toBeGreaterThanOrEqual(44);
  }
});
