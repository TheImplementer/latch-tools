// Zooming, moving the page and undo in the signing editor. What counts is that
// a signature stays where it was put: on the screen at every zoom, and in the
// signed file.

import { expect, test, type Page } from "@playwright/test";
import {
  extractText,
  makePlacementPdf,
  makeSignaturePng,
  placementText,
} from "./fixtures";
import { inset, openTool, renderSamples, type NRect } from "./helpers";
import {
  chooseMethod,
  createByDrawing,
  createByUpload,
  dialog,
  dragItemTo,
  itemRect,
  items,
  openCreator,
  openSigner,
  signAndDownload,
  useSignature,
} from "./signing";

const el = (page: Page, name: string) => page.locator(`[data-el="${name}"]`);
const hint = (page: Page) => el(page, "editor-hint");

async function zoomTo(page: Page, pct: string) {
  for (let i = 0; i < 7; i++) {
    if ((await el(page, "zoom-level").textContent()) === pct) return;
    await el(page, "zoom-in").click();
  }
  await expect(el(page, "zoom-level")).toHaveText(pct);
}

/** Scroll the zoomed page until (x, y) is in the middle of its window. */
const panTo = (page: Page, x: number, y: number) =>
  el(page, "stage-wrap").evaluate(
    (w, [x, y]) => {
      const c = w.querySelector("canvas")!.getBoundingClientRect();
      w.scrollIntoView({ block: "center" });
      w.scrollLeft = x * c.width - w.clientWidth / 2;
      w.scrollTop = y * c.height - w.clientHeight / 2;
    },
    [x, y],
  );
const scrolled = (page: Page) =>
  el(page, "stage-wrap").evaluate((w) => [w.scrollLeft, w.scrollTop]);

/** Where an item is on screen, measured against the page's own picture. */
const onScreen = (page: Page, index = 0): Promise<NRect> =>
  page.evaluate((i) => {
    const c = document.querySelector('[data-el="stage"]')!.getBoundingClientRect();
    const r = document.querySelectorAll("[data-sign-item]")[i].getBoundingClientRect();
    return {
      x: (r.left - c.left) / c.width,
      y: (r.top - c.top) / c.height,
      w: r.width / c.width,
      h: r.height / c.height,
    };
  }, index);

async function expectInPlace(page: Page, r: NRect, when: string) {
  const at = await onScreen(page);
  for (const k of ["x", "y", "w", "h"] as const)
    expect(Math.abs(at[k] - r[k]), `${k}, ${when}`).toBeLessThan(0.003);
}

/** Drag an item by its middle to a point of the page that is in view. */
async function dragInView(page: Page, to: { x: number; y: number }, index = 0) {
  const p = await page.evaluate(
    ([i, x, y]) => {
      const c = document.querySelector('[data-el="stage"]')!.getBoundingClientRect();
      const w = document.querySelector('[data-el="stage-wrap"]')!.getBoundingClientRect();
      const r = document.querySelectorAll("[data-sign-item]")[i].getBoundingClientRect();
      const pts = [
        [r.left + r.width / 2, r.top + r.height / 2],
        [c.left + c.width * x, c.top + c.height * y],
      ];
      for (const [px, py] of pts)
        if (px < w.left || px > w.right || py < w.top || py > w.bottom)
          throw new Error(`out of view: ${JSON.stringify([pts, w])}`);
      return pts;
    },
    [index, to.x, to.y],
  );
  await page.mouse.move(p[0][0], p[0][1]);
  await page.mouse.down();
  await page.mouse.move((p[0][0] + p[1][0]) / 2, (p[0][1] + p[1][1]) / 2);
  await page.mouse.move(p[1][0], p[1][1]);
  await page.mouse.up();
}

for (const rotate of [0, 90] as const) {
  for (const viewport of [
    { width: 1366, height: 850 },
    { width: 390, height: 844 },
  ]) {
    test(`a signature placed while zoomed in is in the same place in the file: ${rotate}°, ${viewport.width}px`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const cropBox: [number, number, number, number] = [60, 120, 460, 720];
      await openSigner(page, await makePlacementPdf({ pages: 2, rotate, cropBox }));
      await page.getByRole("button", { name: "Next", exact: true }).click();
      await expect(el(page, "widget-title")).toHaveText("Page 2 of 2");
      await zoomTo(page, "300%");
      await panTo(page, 0.35, 0.3);
      const middle = await el(page, "stage-wrap").evaluate((w) => {
        const c = w.querySelector("canvas")!.getBoundingClientRect();
        const b = w.getBoundingClientRect();
        return {
          x: (b.left + b.width / 2 - c.left) / c.width,
          y: (b.top + b.height / 2 - c.top) / c.height,
        };
      });
      await createByUpload(page, makeSignaturePng());
      const placed = await itemRect(page);
      // In the middle of what was in the frame, not off in its usual corner.
      expect(placed.x + placed.w / 2).toBeCloseTo(middle.x, 1);
      expect(placed.y + placed.h / 2).toBeCloseTo(middle.y, 1);

      await dragInView(page, { x: 0.28, y: 0.27 });
      const rect = await itemRect(page);
      expect(rect.x + rect.w / 2).toBeCloseTo(0.28, 2);
      expect(rect.y + rect.h / 2).toBeCloseTo(0.27, 2);

      await expectInPlace(page, rect, "300%");
      await page.setViewportSize({ width: viewport.width - 30, height: viewport.height - 60 });
      await expect(async () => expectInPlace(page, rect, "resized")).toPass();
      for (const pct of ["250%", "200%", "150%", "125%", "100%"]) {
        await el(page, "zoom-out").click();
        await expect(el(page, "zoom-level")).toHaveText(pct);
        await expectInPlace(page, rect, pct);
      }
      // On a phone the page fills the width as it is, and this does nothing.
      await el(page, "zoom-fit").click({ force: true });
      await expectInPlace(page, rect, "fit");
      expect(await itemRect(page)).toEqual(rect);

      const { bytes } = await signAndDownload(page);
      const gap = 0.012;
      const out = await renderSamples(page, bytes, 2, [
        inset(rect, 0.25),
        { x: rect.x, y: rect.y - gap - 0.02, w: rect.w, h: 0.02 },
        { x: rect.x, y: rect.y + rect.h + gap, w: rect.w, h: 0.02 },
        { x: rect.x - gap - 0.02, y: rect.y, w: 0.02, h: rect.h },
        { x: rect.x + rect.w + gap, y: rect.y, w: 0.02, h: rect.h },
      ]);
      expect(out.samples[0].min, "ink where it was placed").toBeLessThan(90);
      out.samples.slice(1).forEach((s, i) =>
        expect(s.min, ["above", "below", "left", "right"][i]).toBeGreaterThan(150),
      );
      expect((await extractText(bytes))[1]).toContain(placementText(2));
    });
  }
}

test("drawn, typed and imported signatures all go where they were put while zoomed in", async ({
  page,
}) => {
  const source = await makePlacementPdf();
  await openSigner(page, source);
  await zoomTo(page, "200%");
  const spots = [
    { x: 0.3, y: 0.2 },
    { x: 0.6, y: 0.35 },
    { x: 0.4, y: 0.75 },
  ];
  const make = [
    () => createByDrawing(page),
    async () => {
      await openCreator(page);
      await chooseMethod(page, "Type");
      await el(page, "type-input").fill("Robin Sample");
      await useSignature(page);
    },
    () => createByUpload(page, makeSignaturePng()),
  ];
  const rects: NRect[] = [];
  for (const [i, create] of make.entries()) {
    await panTo(page, spots[i].x, spots[i].y);
    await create();
    await expect(items(page)).toHaveCount(i + 1);
    await dragInView(page, spots[i], i);
    rects.push(await itemRect(page, i));
    expect(rects[i].x + rects[i].w / 2).toBeCloseTo(spots[i].x, 1);
    expect(rects[i].y + rects[i].h / 2).toBeCloseTo(spots[i].y, 1);
  }
  const { bytes } = await signAndDownload(page);
  const { samples } = await renderSamples(page, bytes, 1, rects);
  samples.forEach((s, i) => expect(s.min, ["drawn", "typed", "imported"][i]).toBeLessThan(110));
  expect(await extractText(bytes)).toEqual(await extractText(source));
});

test("dragging the zoomed page never moves a signature, nor the other way round", async ({
  page,
}) => {
  await openSigner(page, await makePlacementPdf());
  await zoomTo(page, "300%");
  await panTo(page, 0.5, 0.5);
  await createByUpload(page, makeSignaturePng());
  await panTo(page, 0.5, 0.5);
  const rect = await itemRect(page);
  const from = await scrolled(page);
  await dragInView(page, { x: 0.52, y: 0.53 });
  expect(await scrolled(page)).toEqual(from);
  const moved = await itemRect(page);
  expect(moved).not.toEqual(rect);

  // From a bare part of the page, just above the signature.
  const box = (await items(page).first().boundingBox())!;
  const at = { x: box.x + box.width / 2, y: box.y - 70 };
  await page.mouse.move(at.x, at.y);
  await page.mouse.down();
  await page.mouse.move(at.x - 40, at.y + 25, { steps: 4 });
  await page.mouse.up();
  const to = await scrolled(page);
  expect(Math.abs(to[0] - from[0] - 40)).toBeLessThan(3);
  expect(Math.abs(to[1] - from[1] + 25)).toBeLessThan(3);
  expect(await itemRect(page)).toEqual(moved);

  // Pressing the remove button and thinking better of it does neither.
  await items(page).first().click();
  await panTo(page, 0.5, 0.5);
  const still = await scrolled(page);
  const del = (await page.locator(".sg-del").boundingBox())!;
  await page.mouse.move(del.x + 14, del.y + 14);
  await page.mouse.down();
  await page.mouse.move(del.x + 90, del.y - 40, { steps: 4 });
  await page.mouse.up();
  await expect(items(page)).toHaveCount(1);
  expect(await scrolled(page)).toEqual(still);
});

test("the keyboard moves and resizes while zoomed, and what it moves stays in view", async ({
  page,
}) => {
  await openSigner(page, await makePlacementPdf());
  await zoomTo(page, "300%");
  await panTo(page, 0.5, 0.5);
  // The frame itself can be reached, so the arrow keys can scroll the page.
  await expect(el(page, "stage-wrap")).toHaveAttribute("tabindex", "0");
  await createByUpload(page, makeSignaturePng());
  const item = items(page).first();
  await item.focus();
  const a = await itemRect(page);
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("-");
  const b = await itemRect(page);
  expect(b.w).toBeLessThan(a.w);
  expect(b.x + b.w / 2 - a.x - a.w / 2).toBeCloseTo(0.01, 3);
  for (let i = 0; i < 9; i++) await page.keyboard.press("Shift+ArrowDown");
  const inView = await page.evaluate(() => {
    const w = document.querySelector('[data-el="stage-wrap"]')!.getBoundingClientRect();
    const r = document.querySelector("[data-sign-item]")!.getBoundingClientRect();
    return r.top >= w.top && r.bottom <= w.bottom && r.bottom <= innerHeight;
  });
  expect(inView).toBe(true);
  await expect(item).toBeFocused();
});

test("undo takes back each change, on the page it was made on", async ({ page }) => {
  await openSigner(page, await makePlacementPdf({ pages: 3 }));
  const undo = el(page, "undo-btn");
  await expect(undo).toBeDisabled();
  await createByUpload(page, makeSignaturePng());
  const first = await itemRect(page);
  await dragItemTo(page, 0, { x: 0.4, y: 0.4 });
  const second = await itemRect(page);
  // A run of key presses is one step.
  await items(page).first().focus();
  for (let i = 0; i < 3; i++) await page.keyboard.press("ArrowUp");
  await el(page, "copy-all-btn").click();
  await expect(page.locator(".strip-badge")).toHaveCount(3);
  await el(page, "clear-btn").click();
  await expect(items(page)).toHaveCount(0);
  await page.getByRole("button", { name: "Next", exact: true }).click();
  await expect(el(page, "widget-title")).toHaveText("Page 2 of 3");

  await undo.click();
  await expect(hint(page)).toHaveText("Undid clearing page 1.");
  await expect(el(page, "widget-title")).toHaveText("Page 1 of 3");
  await expect(items(page)).toHaveCount(1);
  await undo.click();
  await expect(hint(page)).toHaveText("Undid copying the signature to the other pages.");
  await expect(page.locator(".strip-badge")).toHaveCount(1);
  await undo.click();
  await expect(hint(page)).toHaveText("Undid moving the signature on page 1.");
  expect(await itemRect(page)).toEqual(second);
  await undo.click();
  expect(await itemRect(page)).toEqual(first);
  // Safari doesn't focus a button that is clicked, so press this one.
  await undo.focus();
  await page.keyboard.press("Enter");
  await expect(hint(page)).toHaveText("Undid adding the signature on page 1.");
  await expect(items(page)).toHaveCount(0);
  await expect(undo).toBeDisabled();
  await expect(el(page, "apply-btn")).toBeDisabled();
  // The button that was pressed has gone grey; the keyboard isn't lost with it.
  await expect(el(page, "add-sig-btn")).toBeFocused();
});

test("a removed signature comes back whole, and is in the file", async ({ page }) => {
  await openSigner(page, await makePlacementPdf());
  await createByUpload(page, makeSignaturePng());
  await dragItemTo(page, 0, { x: 0.4, y: 0.3 });
  const rect = await itemRect(page);
  await items(page).first().focus();
  await page.keyboard.press("Delete");
  await expect(items(page)).toHaveCount(0);
  await el(page, "undo-btn").click();
  await expect(hint(page)).toHaveText("Undid removing the signature.");
  expect(await itemRect(page)).toEqual(rect);
  const { bytes } = await signAndDownload(page);
  const { samples } = await renderSamples(page, bytes, 1, [inset(rect, 0.25)]);
  expect(samples[0].min).toBeLessThan(90);
});

test("the pages can be stepped through or typed, and the zoom stays", async ({ page }) => {
  await openSigner(page, await makePlacementPdf({ pages: 12 }));
  const title = el(page, "widget-title");
  await el(page, "zoom-fit").click();
  const level = await el(page, "zoom-level").textContent();
  expect(level).not.toBe("100%");
  const next = page.getByRole("button", { name: "Next", exact: true });
  await next.focus();
  await page.keyboard.press("Enter");
  await expect(title).toHaveText("Page 2 of 12");
  await expect(next).toBeFocused();
  await expect(el(page, "zoom-level")).toHaveText(level!);
  const field = page.locator(".page-input");
  await field.fill("12");
  await field.press("Enter");
  await expect(title).toHaveText("Page 12 of 12");
  await expect(next).toHaveAttribute("aria-disabled", "true");
  const inStrip = await el(page, "filmstrip").evaluate((s) => {
    const b = s.querySelector('[data-thumb="11"]')!.getBoundingClientRect();
    const r = s.getBoundingClientRect();
    return b.left >= r.left - 1 && b.right <= r.right + 1;
  });
  expect(inStrip).toBe(true);
  await expect(page.locator('[data-thumb="11"]')).toHaveAttribute("aria-current", "true");
});

test("a page that can't be drawn says so, and takes no signature", async ({ page }) => {
  await openSigner(page, await makePlacementPdf({ pages: 2 }));
  await createByUpload(page, makeSignaturePng());
  const rect = await itemRect(page);
  await page.evaluate(() => {
    const w = window as unknown as { real: typeof HTMLCanvasElement.prototype.getContext };
    w.real = HTMLCanvasElement.prototype.getContext;
    // What a browser does when it can't find the memory.
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, ...args: unknown[]) {
      return this.dataset.el || this.width * this.height < 500_000 ? w.real.apply(this, args as never) : null;
    } as never;
  });
  const failed = "We couldn't show page 2. Go to another page and come back to try again.";
  await page.getByRole("button", { name: "Next", exact: true }).click();
  await expect(hint(page)).toHaveText(failed);
  await el(page, "add-sig-btn").click();
  await expect(hint(page)).toHaveText(failed);
  await expect(items(page)).toHaveCount(0);
  await expect(page.locator(".strip-badge")).toHaveCount(1);

  await page.evaluate(() => {
    HTMLCanvasElement.prototype.getContext = (window as unknown as { real: never }).real;
  });
  await page.getByRole("button", { name: "Previous", exact: true }).click();
  await expect(items(page)).toHaveCount(1);
  expect(await itemRect(page)).toEqual(rect);
  await page.getByRole("button", { name: "Next", exact: true }).click();
  await expect(hint(page)).toHaveText(/^Nothing placed on page 2 yet/);
});

test("the signature picker talks about choosing an image, not uploading one", async ({ page }) => {
  await openTool(page, "/sign-pdf/");
  await openSigner(page, await makePlacementPdf());
  await openCreator(page);
  await chooseMethod(page, "Image");
  await expect(el(page, "upload-browse")).toHaveText("Choose image");
  expect(await dialog(page).innerText()).not.toMatch(/upload/i);
});

test.describe("on a touch screen", () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });

  async function open(page: Page) {
    // Playwright's desktop engines report a mouse even with touch switched on.
    await page.addInitScript(() => {
      const real = window.matchMedia.bind(window);
      window.matchMedia = (q: string) =>
        q === "(hover: none) and (pointer: coarse)"
          ? ({ matches: true } as MediaQueryList)
          : real(q);
    });
    await openSigner(page, await makePlacementPdf());
    await zoomTo(page, "200%");
    await panTo(page, 0.5, 0.5);
    await createByUpload(page, makeSignaturePng());
    await panTo(page, 0.5, 0.5);
  }
  const touchAction = (page: Page) =>
    items(page).first().evaluate((n) => getComputedStyle(n).touchAction);

  test("a finger moves a signature only once it has been tapped", async ({ page }) => {
    await open(page);
    const item = items(page).first();
    const rect = await itemRect(page);
    const swipe = (dx: number, dy: number, id = 7) =>
      item.evaluate(
        (n, [dx, dy, id]) => {
          n.setPointerCapture = () => {};
          const b = n.getBoundingClientRect();
          const fire = (type: string, x: number, y: number) =>
            n.dispatchEvent(
              new PointerEvent(type, {
                pointerId: id,
                pointerType: "touch",
                clientX: b.left + b.width / 2 + x,
                clientY: b.top + b.height / 2 + y,
                bubbles: true,
              }),
            );
          fire("pointerdown", 0, 0);
          fire("pointermove", dx, dy);
          fire("pointerup", dx, dy);
        },
        [dx, dy, id],
      );
    // Just added, so it is selected and moves at once.
    expect(await touchAction(page)).toBe("none");
    await swipe(20, 30);
    const moved = await itemRect(page);
    expect(moved.x).toBeGreaterThan(rect.x);
    expect(moved.y).toBeGreaterThan(rect.y);

    // A tap beside it lets go. From then on a finger across it scrolls.
    const b = (await item.boundingBox())!;
    await page.touchscreen.tap(b.x + b.width / 2, b.y - 60);
    await expect(item).not.toHaveClass(/is-selected/);
    await expect(hint(page)).toContainText("Tap one to select it");
    expect(await touchAction(page)).toBe("manipulation");
    await swipe(20, 30);
    expect(await itemRect(page)).toEqual(moved);
    await expect(item).not.toHaveClass(/is-selected/);

    await item.tap();
    await expect(item).toHaveClass(/is-selected/);
    expect(await touchAction(page)).toBe("none");
    await swipe(-20, -30);
    expect((await itemRect(page)).x).toBeLessThan(moved.x);
  });

  // Real fingers, as far as the browser is concerned: only Chromium lets a test
  // send them. They show that the scrolling really is left to the browser.
  test("real touches scroll the page or move the signature, never both", async ({
    page,
    browserName,
  }) => {
    test.skip(browserName !== "chromium", "needs Chromium's own input events");
    await open(page);
    const cdp = await page.context().newCDPSession(page);
    const item = items(page).first();
    const swipe = async (x: number, y: number, dx: number, dy: number) => {
      const send = (type: string, touchPoints: { x: number; y: number }[]) =>
        cdp.send("Input.dispatchTouchEvent", { type: type as "touchStart", touchPoints });
      await send("touchStart", [{ x, y }]);
      for (let i = 1; i <= 8; i++) await send("touchMove", [{ x: x + (dx * i) / 8, y: y + (dy * i) / 8 }]);
      await send("touchEnd", []);
      await page.waitForTimeout(300);
    };
    const mid = async () => {
      const b = (await item.boundingBox())!;
      return [b.x + b.width / 2, b.y + b.height / 2] as const;
    };
    const from = await scrolled(page);
    const rect = await itemRect(page);
    await swipe(...(await mid()), -30, 40);
    expect(await scrolled(page)).toEqual(from);
    const moved = await itemRect(page);
    expect(moved.x).toBeLessThan(rect.x);

    const [x, y] = await mid();
    await page.touchscreen.tap(x, y - 90);
    await expect(item).not.toHaveClass(/is-selected/);
    await swipe(x, y, -60, 0);
    expect((await scrolled(page))[0]).toBeGreaterThan(from[0] + 20);
    expect(await itemRect(page)).toEqual(moved);
  });
});
