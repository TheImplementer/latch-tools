// The shared styles' promises: enough contrast in both themes, a focus outline
// that survives forced colours, and no spinning for people who asked for none.

import { expect, test, type Page } from "@playwright/test";
import { openTool } from "./helpers";

/** WCAG contrast between two of global.css's colour tokens. */
const contrast = (page: Page, a: string, b: string) =>
  page.evaluate(
    ([a, b]) => {
      const luminance = (token: string) => {
        const probe = document.createElement("i");
        probe.style.color = `var(${token})`;
        document.body.append(probe);
        const [r, g, bl] = getComputedStyle(probe)
          .color.match(/[\d.]+/g)!
          .map((v) => Number(v) / 255)
          .map((v) =>
            v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4,
          );
        probe.remove();
        return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
      };
      const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
      return (x + 0.05) / (y + 0.05);
    },
    [a, b] as const,
  );

for (const colorScheme of ["light", "dark"] as const) {
  test(`${colorScheme}: text and control edges have enough contrast`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme });
    await page.goto("/");
    for (const surface of ["--page", "--surface", "--surface-soft"]) {
      for (const [token, least] of [
        ["--text", 7],
        ["--text-soft", 4.5],
        ["--text-faint", 4.5],
        ["--accent-text", 4.5],
        ["--danger", 4.5],
        ["--border-strong", 3],
        ["--focus", 3],
      ] as const) {
        expect(
          await contrast(page, token, surface),
          `${token} on ${surface}`,
        ).toBeGreaterThanOrEqual(least);
      }
    }
    expect(
      await contrast(page, "--button-text", "--accent"),
    ).toBeGreaterThanOrEqual(4.5);
  });
}

test("focus is a solid outline set off from the control", async ({ page }) => {
  await page.goto("/heic-to-jpg/");
  const browse = page.getByRole("button", { name: "Browse files" });
  await browse.focus();
  await expect(browse).toHaveCSS("outline-style", "solid");
  await expect(browse).toHaveCSS("outline-width", "2px");
  await expect(browse).toHaveCSS("outline-offset", "2px");
});

for (const path of ["/base64-to-image/", "/image-to-base64/"]) {
  test(`${path}: the text box shows that it has focus`, async ({ page }) => {
    await page.goto(path);
    const box = page.locator(".b64-area");
    // The output box is on the finished screen.
    await box.evaluate((el) =>
      el.closest(".widget-state")!.removeAttribute("hidden"),
    );
    await expect(box).toHaveCSS("box-shadow", "none");
    await box.focus();
    await expect(box).not.toHaveCSS("box-shadow", "none");
  });
}

test("a long result title doesn't squash the badge beside it", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 700 });
  await page.goto("/base64-to-image/");
  await page.locator("#state-done").evaluate((el) => {
    el.removeAttribute("hidden");
    el.querySelector("#done-title")!.textContent =
      "A longer sentence about what was made, and what to do next. ".repeat(3);
  });
  const badge = (await page
    .locator("#state-done .result-badge")
    .boundingBox())!;
  expect(badge.width).toBe(40);
});

test("forced colours keep a focus outline on a widget that draws its own", async ({
  page,
  browserName,
}) => {
  test.skip(browserName === "webkit", "Safari has no forced-colours mode");
  await page.emulateMedia({ forcedColors: "active" });
  await page.goto("/resize-image/");
  // This page's scoped styles say `outline: none` and use a shadow instead.
  const stops = await page.locator("button, input, select, a").count();
  for (let i = 0; i < Math.min(stops, 20); i++) {
    await page.keyboard.press("Tab");
    const width = await page.evaluate(() => {
      const s = getComputedStyle(document.activeElement!);
      return s.outlineStyle === "none" ? 0 : parseFloat(s.outlineWidth);
    });
    expect(width).toBeGreaterThanOrEqual(2);
  }
});

test("with reduced motion the spinner is still and the words carry on", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  // Hold the worker back, so the working state stays up to be looked at.
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route(/email.*\.js/, async (route) => {
    if (/worker/.test(route.request().url())) await held;
    await route.continue();
  });
  await page.goto("/eml-to-pdf/");
  await page.locator('[data-ready="true"]').first().waitFor();
  await page.locator('input[type="file"]').setInputFiles({
    name: "note.eml",
    mimeType: "message/rfc822",
    buffer: Buffer.from("From: a@example.com\r\nSubject: Hi\r\n\r\nHello"),
  });
  await page.getByRole("button", { name: "Open email" }).click();

  const working = page.locator(".proc:visible");
  await expect(working.locator(".spinner")).toHaveCSS("animation-name", "none");
  await expect(working).toContainText("Opening the file");
  await expect(working.locator('.ps[role="status"]')).not.toBeEmpty();
  release();
  await expect(working).toHaveCount(0);
});

for (const path of [
  "/redact-pdf/",
  "/sign-pdf/",
  "/heic-to-jpg/",
  "/webp-to-png/",
  "/png-to-jpg/",
  "/jfif-to-jpg/",
]) {
  test(`${path}: the chooser and its limits fit in the first 600px`, async ({
    browser,
  }) => {
    for (const options of [
      { viewport: { width: 1366, height: 850 } },
      // A real touch screen: the drag-and-drop prompt isn't shown on one.
      { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
    ]) {
      const context = await browser.newContext(options);
      const page = await context.newPage();
      await page.goto(path);
      const hint = (await page.locator(".dz-hint").first().boundingBox())!;
      expect(hint.y + hint.height).toBeLessThanOrEqual(600);
      await context.close();
    }
  });
}

// Each of these had a button inside something that also called itself a button.
for (const path of [
  "/tiff-to-jpg/",
  "/cr2-to-jpg/",
  "/rar-to-zip/",
  "/eml-to-pdf/",
  "/exif-viewer/",
  "/remove-exif/",
  "/resize-image/",
  "/image-to-base64/",
  "/gif-compressor/",
  "/gif-speed-changer/",
  "/gif-to-frames/",
  "/gif-to-mp4/",
]) {
  test(`${path}: Browse is the one control for choosing a file`, async ({
    page,
  }) => {
    await openTool(page, path);
    const zone = page.locator(".dropzone");
    await expect(zone).not.toHaveAttribute("role");
    await expect(zone).not.toHaveAttribute("tabindex");
    const browse = zone.getByRole("button");
    await expect(browse).toHaveCount(1);
    // The limits are read out with it.
    await expect(browse).toHaveAccessibleDescription(/\d/);

    let choosers = 0;
    page.on("filechooser", () => choosers++);
    for (const press of [
      () => browse.press("Enter"),
      // A mouse can still use the space round it.
      () => zone.click({ position: { x: 8, y: 8 } }),
    ]) {
      await Promise.all([page.waitForEvent("filechooser"), press()]);
    }
    await page.waitForTimeout(200);
    expect(choosers).toBe(2);
  });
}
