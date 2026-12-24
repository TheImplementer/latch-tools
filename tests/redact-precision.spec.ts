// Zooming, moving the page, and placing boxes without dragging. What counts is
// where the bars end up in the exported pixels, so that is what is checked.

import { expect, test, type Page } from "@playwright/test";
import {
  DISPLACED_RECTS,
  FIND,
  SECRET_RECT,
  countTextItems,
  extractPageImages,
  makeDisplacedPdf,
  makeFindPdf,
  makeTestPng,
} from "./fixtures";
import {
  createCopy,
  countRed,
  downloadBytes,
  dragBox,
  inset,
  openTool,
  sampleRect,
  type NRect,
} from "./helpers";

const A4: [number, number] = [595, 842];
const LANDSCAPE: [number, number] = [842, 595];
const el = (page: Page, name: string) => page.locator(`[data-el="${name}"]`);
const panel = (page: Page, name: string) =>
  page.locator(`[data-panel="${name}"]`);

async function openPdf(page: Page, sizes: [number, number][]) {
  await openTool(page, "/redact-pdf/");
  await el(page, "file-input").setInputFiles({
    name: "letters.pdf",
    mimeType: "application/pdf",
    buffer: Buffer.from(await makeDisplacedPdf(sizes)),
  });
  await expect(panel(page, "editor")).toBeVisible();
}
/** Export, and return each page's picture. */
async function exportPages(page: Page) {
  await createCopy(page);
  await expect(panel(page, "done")).toBeVisible();
  const [d] = await Promise.all([
    page.waitForEvent("download"),
    el(page, "download-btn").click(),
  ]);
  const bytes = await downloadBytes(d);
  expect((await countTextItems(bytes)).every((n) => n === 0)).toBe(true);
  return extractPageImages(bytes);
}
const barAt = (page: Page, jpeg: Uint8Array, r: NRect) =>
  sampleRect(page, jpeg, "image/jpeg", inset(r));

/** Scroll the zoomed page until `r` is in the middle of its window. */
const panTo = (page: Page, r: NRect) =>
  el(page, "stage-wrap").evaluate((w, r) => {
    const c = w.querySelector("canvas")!.getBoundingClientRect();
    w.scrollIntoView({ block: "center" });
    w.scrollLeft = (r.x + r.w / 2) * c.width - w.clientWidth / 2;
    w.scrollTop = (r.y + r.h / 2) * c.height - w.clientHeight / 2;
  }, r);

/** dragBox centres the whole page. Zoomed in, only the part in view counts. */
async function drag(page: Page, from: [number, number], to: [number, number]) {
  const pts = await el(page, "stage").evaluate(
    (c, ps) => {
      const b = c.getBoundingClientRect();
      const w = c.parentElement!.getBoundingClientRect();
      return ps.map(([x, y]) => {
        const p = { x: b.left + b.width * x, y: b.top + b.height * y };
        if (p.x < w.left || p.x > w.right || p.y < w.top || p.y > w.bottom)
          throw new Error(
            `(${x}, ${y}) is out of view: ${JSON.stringify([p, w, b])}`,
          );
        return p;
      });
    },
    [from, to],
  );
  await page.mouse.move(Math.floor(pts[0].x), Math.floor(pts[0].y));
  await page.mouse.down();
  await page.mouse.move((pts[0].x + pts[1].x) / 2, (pts[0].y + pts[1].y) / 2);
  await page.mouse.move(Math.ceil(pts[1].x), Math.ceil(pts[1].y));
  await page.mouse.up();
}

for (const [shape, size] of [
  ["portrait", A4],
  ["landscape", LANDSCAPE],
] as const) {
  for (const viewport of [
    { width: 1366, height: 850 },
    { width: 390, height: 844 },
  ]) {
    test(`a box drawn while zoomed covers the same words in the file: ${shape}, ${viewport.width}px`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      await openPdf(page, [A4, size]);
      const { control } = DISPLACED_RECTS;
      const wrap = el(page, "stage-wrap");
      const level = el(page, "zoom-level");
      await expect(level).toHaveText("100%");
      await expect(el(page, "zoom-out")).toHaveAttribute(
        "aria-disabled",
        "true",
      );
      await page.locator('[data-thumb="1"]').click();
      await expect(el(page, "widget-title")).toHaveText("Page 2 of 2");
      const whole = (await el(page, "stage").boundingBox())!.width;
      for (const pct of ["125%", "150%", "200%", "250%", "300%"]) {
        await el(page, "zoom-in").click();
        await expect(level).toHaveText(pct);
      }
      const big = (await el(page, "stage").boundingBox())!.width;
      expect(Math.abs(big / whole - 3)).toBeLessThan(0.02);

      // Only the red name, tightly: it sits a little inside name2.
      const name = { x: 0.095, y: 0.49, w: size === A4 ? 0.23 : 0.17, h: 0.036 };
      await panTo(page, name);
      expect(await wrap.evaluate((w) => w.scrollLeft + w.scrollTop)).toBeGreaterThan(0);
      await drag(
        page,
        [name.x, name.y],
        [name.x + name.w * 0.6, name.y + name.h],
      );
      await expect(el(page, "editor-hint")).toContainText("1 area");

      // The window changes shape with the page still zoomed. Then take the
      // corner the rest of the way: the handle has to be where it's drawn.
      await page.setViewportSize({
        width: viewport.width - 30,
        height: viewport.height - 60,
      });
      // The zoom reads the same before and after, so wait for the page itself
      // to have been measured again.
      await page.evaluate(async (w) => {
        const frame = () => new Promise((done) => requestAnimationFrame(done));
        while (innerWidth !== w) await frame();
        await frame();
        await frame();
      }, viewport.width - 30);
      await expect(level).toHaveText("300%");
      await panTo(page, name);
      await drag(
        page,
        [name.x + name.w * 0.6, name.y + name.h],
        [name.x + name.w, name.y + name.h],
      );
      await expect(el(page, "editor-hint")).toContainText("1 area");

      // Back out: the same box, now drawn small.
      await el(page, "zoom-fit").click();
      await expect(level).toHaveText("100%");

      const [, jpeg] = await exportPages(page);
      expect((await barAt(page, jpeg, name)).max).toBeLessThan(24);
      expect((await countRed(page, jpeg)).n, "red pixels left").toBe(0);
      // Just past the bar on every side is still paper, so it didn't get there
      // by covering too much.
      for (const [side, r] of Object.entries({
        above: { x: 0.1, y: name.y - 0.025, w: 0.1, h: 0.01 },
        below: { x: 0.1, y: name.y + name.h + 0.015, w: 0.1, h: 0.01 },
        left: { x: name.x - 0.04, y: 0.5, w: 0.02, h: 0.01 },
        right: { x: name.x + name.w + 0.02, y: 0.5, w: 0.02, h: 0.01 },
      }))
        expect((await barAt(page, jpeg, r)).min, side).toBeGreaterThan(240);
      expect((await barAt(page, jpeg, control)).mean).toBeGreaterThan(200);
    });
  }
}

test("Fit width fills the window and stays on from page to page", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1366, height: 850 });
  await openPdf(page, [A4, LANDSCAPE]);
  const fills = () =>
    el(page, "stage-wrap").evaluate((w) => {
      const c = w.querySelector("canvas")!.getBoundingClientRect();
      const s = getComputedStyle(w);
      const room =
        w.clientWidth - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight);
      return Math.abs(c.width - room);
    });
  await expect(el(page, "zoom-fit")).toHaveText("Fit width");
  await el(page, "zoom-fit").click();
  await expect(el(page, "zoom-fit")).toHaveText("Whole page");
  expect(await fills()).toBeLessThan(2);

  await page.getByRole("button", { name: "Next", exact: true }).click();
  await expect(el(page, "widget-title")).toHaveText("Page 2 of 2");
  expect(await fills()).toBeLessThan(2);

  // A page this shape is as wide as it goes already, or close to it.
  await page.getByRole("button", { name: "Previous", exact: true }).click();
  await expect(el(page, "widget-title")).toHaveText("Page 1 of 2");
  await el(page, "zoom-fit").click();
  await expect(el(page, "zoom-level")).toHaveText("100%");
  // It can't be zoomed without end either.
  for (let i = 0; i < 6; i++) await el(page, "zoom-in").click();
  await expect(el(page, "zoom-level")).toHaveText("400%");
  await expect(el(page, "zoom-in")).toHaveAttribute("aria-disabled", "true");
});

test("Move page drags the page and never leaves a box", async ({ page }) => {
  await openPdf(page, [A4]);
  await dragBox(page, el(page, "stage"), DISPLACED_RECTS.name1);
  await page.locator(".seg", { hasText: "Move page" }).click();
  for (let i = 0; i < 5; i++) await el(page, "zoom-in").click();
  await panTo(page, { x: 0.4, y: 0.4, w: 0.1, h: 0.1 });
  const at = () =>
    el(page, "stage-wrap").evaluate((w) => [w.scrollLeft, w.scrollTop]);
  const [x0, y0] = await at();
  const box = (await el(page, "stage-wrap").boundingBox())!;
  const mid = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  await page.mouse.move(mid.x, mid.y);
  await page.mouse.down();
  await page.mouse.move(mid.x - 40, mid.y - 50, { steps: 4 });
  await page.mouse.up();
  const [x1, y1] = await at();
  expect(Math.abs(x1 - x0 - 40)).toBeLessThan(3);
  expect(Math.abs(y1 - y0 - 50)).toBeLessThan(3);
  await expect(el(page, "editor-hint")).toContainText("1 area");

  // Dragging from on top of a box moves the page too, not the box: with one
  // step in the history, one undo leaves nothing.
  await panTo(page, DISPLACED_RECTS.name1);
  await page.mouse.move(mid.x, mid.y);
  await page.mouse.down();
  await page.mouse.move(mid.x + 20, mid.y + 30, { steps: 4 });
  await page.mouse.up();
  await el(page, "undo-btn").click();
  await expect(el(page, "undo-btn")).toBeDisabled();
  await expect(el(page, "apply-btn")).toBeDisabled();
});

test("a redaction made without a pointer or a search covers its target", async ({
  page,
}) => {
  await openPdf(page, [A4, A4]);
  const kb = page.keyboard;
  // By Tab from the page number, never by click.
  await page.getByRole("textbox", { name: /^Page .*of 2$/ }).focus();
  await kb.type("2");
  await kb.press("Enter");
  await expect(el(page, "widget-title")).toHaveText("Page 2 of 2");

  const add = page.getByRole("button", { name: "Add box" });
  await add.focus();
  await kb.press("Enter");
  await expect(el(page, "stage")).toBeFocused();
  await expect(el(page, "editor-hint")).toContainText("1 area on page 2");
  // Bring it up to the name, near enough, with the arrow keys…
  for (let i = 0; i < 8; i++) await kb.press("ArrowLeft");
  for (let i = 0; i < 4; i++) await kb.press("Shift+ArrowDown");

  // …and exactly with the fields.
  await page.getByText("Place a box without dragging").focus();
  await kb.press("Enter");
  const { name2, manual, control } = DISPLACED_RECTS;
  const set = async (label: string, v: number) => {
    await page.getByRole("spinbutton", { name: label }).focus();
    await kb.press("ControlOrMeta+a");
    await kb.type(String(Math.round(v * 1000) / 10));
  };
  const setAll = async (r: NRect) => {
    await set("From left", r.x);
    await set("From top", r.y);
    await set("Width", r.w);
    await set("Height", r.h);
  };
  await setAll(name2);
  await expect(page.getByRole("spinbutton", { name: "Width" })).toHaveValue(
    "50",
  );

  // A second box, then back to the first and away with it, and undo.
  await add.focus();
  await kb.press("Enter");
  await setAll(manual);
  const which = page.locator('[data-box="which"]');
  await expect(which).toHaveText("Box 2 of 2");
  await el(page, "stage").focus();
  await kb.press("p");
  await expect(which).toHaveText("Box 1 of 2");
  await expect(el(page, "editor-hint")).toHaveText(
    "Box 1 of 2 on page 2 selected.",
  );
  await kb.press("Delete");
  await expect(which).toHaveText("1 on this page");
  await el(page, "undo-btn").focus();
  await kb.press("Enter");
  await expect(el(page, "editor-hint")).toContainText("Undid deleting a box");

  await el(page, "apply-btn").focus();
  await kb.press("Enter");
  await expect(el(page, "review-title")).toBeFocused();
  await el(page, "review-create").focus();
  await kb.press("Enter");
  await expect(panel(page, "done")).toBeVisible();
  await el(page, "download-btn").focus();
  const [d] = await Promise.all([page.waitForEvent("download"), kb.press("Enter")]);
  const images = await extractPageImages(await downloadBytes(d));
  expect((await barAt(page, images[1], name2)).max).toBeLessThan(24);
  expect((await barAt(page, images[1], manual)).max).toBeLessThan(24);
  expect((await countRed(page, images[1])).n).toBe(0);
  expect((await barAt(page, images[1], control)).mean).toBeGreaterThan(200);
  // Page 1 has no box, so its name is still there.
  expect((await countRed(page, images[0])).n).toBeGreaterThan(100);
});

test("a match on a zoomed page is brought into view", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openTool(page, "/redact-pdf/");
  await el(page, "file-input").setInputFiles({
    name: "statement.pdf",
    mimeType: "application/pdf",
    buffer: Buffer.from(await makeFindPdf()),
  });
  await expect(panel(page, "editor")).toBeVisible();
  for (let i = 0; i < 5; i++) await el(page, "zoom-in").click();
  await el(page, "find-input").fill(FIND.name);
  await el(page, "find-btn").click();
  const next = page.getByRole("button", { name: `Next match for ${FIND.name}` });
  for (const n of [1, 2, 3]) {
    await next.click();
    await expect(el(page, "widget-title")).toHaveText(`Page ${n} of 4`);
    const box = {
      x: Number(await page.locator('[data-box="x"]').inputValue()) / 100,
      y: Number(await page.locator('[data-box="y"]').inputValue()) / 100,
    };
    const seen = await el(page, "stage-wrap").evaluate((w, b) => {
      const c = w.querySelector("canvas")!.getBoundingClientRect();
      const r = w.getBoundingClientRect();
      const x = c.left + b.x * c.width;
      const y = c.top + b.y * c.height;
      return (
        x >= r.left - 1 && x <= r.right && y >= Math.max(r.top, 62) - 1 &&
        y <= Math.min(r.bottom, innerHeight)
      );
    }, box);
    expect(seen, `match ${n}`).toBe(true);
  }
});

test("an image can be zoomed and marked the same way", async ({ page }) => {
  await openTool(page, "/redact-image/");
  await el(page, "file-input").setInputFiles({
    name: "photo.png",
    mimeType: "image/png",
    buffer: Buffer.from(makeTestPng(1600, 2000)),
  });
  await expect(panel(page, "editor")).toBeVisible();
  await expect(page.getByRole("radio", { name: "Move image" })).toBeAttached();
  for (let i = 0; i < 2; i++) await el(page, "zoom-in").click();
  const r = { ...SECRET_RECT, w: 0.3 };
  await panTo(page, r);
  await drag(page, [r.x, r.y], [r.x + r.w, r.y + r.h]);
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
  await createCopy(page);
  await expect(panel(page, "done")).toBeVisible();
  const [d] = await Promise.all([
    page.waitForEvent("download"),
    el(page, "download-btn").click(),
  ]);
  const out = await downloadBytes(d);
  expect((await sampleRect(page, out, "image/png", inset(r))).max).toBeLessThan(
    8,
  );
  const past = { x: r.x + r.w + 0.02, y: r.y, w: 0.2, h: r.h };
  expect(
    (await sampleRect(page, out, "image/png", inset(past))).min,
  ).toBeGreaterThan(150);
});

test.describe("on a touch screen", () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });

  test("the page starts out movable, and Draw is one tap away", async ({
    page,
  }) => {
    // Playwright's desktop engines report a mouse even with touch switched on.
    await page.addInitScript(() => {
      const real = window.matchMedia.bind(window);
      window.matchMedia = (q: string) =>
        q === "(hover: none) and (pointer: coarse)"
          ? ({ matches: true } as MediaQueryList)
          : real(q);
    });
    await openPdf(page, [A4]);
    const stage = el(page, "stage");
    await expect(el(page, "editor-hint")).toHaveText(
      "Choose Draw, then cover anything you want to hide.",
    );
    const touchAction = () =>
      stage.evaluate((c) => getComputedStyle(c).touchAction);
    expect(await touchAction()).toBe("auto");
    await dragBox(page, stage, DISPLACED_RECTS.name1);
    await expect(el(page, "apply-btn")).toBeDisabled();

    await page.locator(".seg", { hasText: "Draw" }).tap();
    expect(await touchAction()).toBe("pinch-zoom");
    await dragBox(page, stage, DISPLACED_RECTS.name1);
    await expect(el(page, "apply-btn")).toBeEnabled();

    // The browser taking a drag over, to zoom, isn't an edit.
    await stage.evaluate((c: HTMLCanvasElement) => {
      c.setPointerCapture = () => {};
      const b = c.getBoundingClientRect();
      const fire = (type: string, x: number, y: number) =>
        c.dispatchEvent(
          new PointerEvent(type, {
            pointerId: 7,
            pointerType: "touch",
            clientX: b.left + b.width * x,
            clientY: b.top + b.height * y,
            bubbles: true,
          }),
        );
      fire("pointerdown", 0.2, 0.7);
      fire("pointermove", 0.6, 0.8);
      fire("pointercancel", 0.6, 0.8);
    });
    await expect(el(page, "editor-hint")).toContainText("1 area");
  });
});
