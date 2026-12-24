// The shared styles' promises: enough contrast in both themes, a focus outline
// that survives forced colours, and no spinning for people who asked for none.

import { expect, test, type Page } from "@playwright/test";
import { makeTestPng, makeTextPdf } from "./fixtures";
import { threeColourGif } from "./gif-fixtures";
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
    await expect(box).toHaveCSS("outline-style", "none");
    await box.focus();
    await expect(box).toHaveCSS("outline-style", "solid");
    await expect(box).toHaveCSS("outline-offset", "2px");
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

/**
 * How wide an outline shows for whatever has focus. A radio or tick box that
 * can't be seen has to show it on its label, or on the text beside it.
 */
const outlineOfFocus = (page: Page) =>
  page.evaluate(() => {
    const width = (el: Element | null) => {
      if (!el || getComputedStyle(el).opacity === "0") return 0;
      const s = getComputedStyle(el);
      return s.outlineStyle === "none" ? 0 : parseFloat(s.outlineWidth);
    };
    const at = document.activeElement!;
    const drawn = [at];
    if (at.matches("input")) {
      if (at.nextElementSibling) drawn.push(at.nextElementSibling);
      if (at.closest("label")) drawn.push(at.closest("label")!);
    }
    return {
      what: at.outerHTML.slice(0, 120),
      radio: at.matches('input[type="radio"]'),
      width: Math.max(...drawn.map(width)),
    };
  });

const pdf = async () => ({
  name: "two.pdf",
  mimeType: "application/pdf",
  buffer: Buffer.from(await makeTextPdf(2)),
});
/** Each with its controls up, and how many of its radios Tab should reach. */
const FOCUS: { name: string; radios: number; open(page: Page): Promise<void> }[] = [
  {
    name: "resize-image",
    radios: 0,
    async open(page) {
      await openTool(page, "/resize-image/");
      await page.locator("#file-input").setInputFiles({
        name: "a.png",
        mimeType: "image/png",
        buffer: Buffer.from(makeTestPng(60, 40)),
      });
      await page.locator("#preset-select").selectOption("custom");
    },
  },
  {
    name: "the redaction editor",
    radios: 1,
    async open(page) {
      await openTool(page, "/redact-pdf/");
      await page.locator('[data-el="file-input"]').setInputFiles(await pdf());
      await expect(page.locator('[data-panel="editor"]')).toBeVisible();
    },
  },
  {
    name: "the sign editor",
    radios: 0,
    async open(page) {
      await openTool(page, "/sign-pdf/");
      await page.locator('[data-el="file-input"]').setInputFiles(await pdf());
      await expect(page.locator('[data-panel="editor"]')).toBeVisible();
    },
  },
  {
    name: "the signature maker",
    radios: 2,
    async open(page) {
      await openTool(page, "/sign-pdf/");
      await page.locator('[data-el="file-input"]').setInputFiles(await pdf());
      await page.locator('[data-el="create-btn"]').click();
      await expect(page.locator('[data-el="sig-dialog"]')).toBeVisible();
    },
  },
  {
    name: "gif-compressor",
    radios: 1,
    async open(page) {
      await openTool(page, "/gif-compressor/");
      await page.locator("#file-input").setInputFiles({
        name: "a.gif",
        mimeType: "image/gif",
        buffer: Buffer.from(threeColourGif()),
      });
      await expect(page.locator("#state-ready")).toBeVisible();
    },
  },
];
for (const forcedColors of ["none", "active"] as const) {
  for (const { name, radios, open } of FOCUS) {
    test(`focus shows on every control in ${name}, forced colours ${forcedColors}`, async ({
      page,
      browserName,
    }) => {
      test.skip(
        browserName === "webkit",
        "Safari has no forced-colours mode, and Tab skips most of its controls",
      );
      await page.emulateMedia({ forcedColors });
      await open(page);
      const seen = new Set<string>();
      let found = 0;
      for (let i = 0; i < 40; i++) {
        await page.keyboard.press("Tab");
        const { what, radio, width } = await outlineOfFocus(page);
        if (what.startsWith("<body")) continue;
        expect(width, what).toBeGreaterThanOrEqual(2);
        if (radio && !seen.has(what)) found++;
        seen.add(what);
      }
      expect(found).toBeGreaterThanOrEqual(radios);
    });
  }
}

// Fills and shadows are gone in forced colours, and an outline means focus.
for (const [name, options, chosen] of [
  ["resize-image", ".fit-btn", '[aria-pressed="true"]'],
  ["the redaction editor", ".seg span", "input:checked + span"],
  ["the redaction editor", ".strip-item", ".is-active"],
  ["the signature maker", ".sg-seg .seg span", "input:checked + span"],
  ["gif-compressor", ".preset", ":has(input:checked)"],
] as const) {
  test(`forced colours still show the chosen ${options} in ${name}`, async ({
    page,
    browserName,
  }) => {
    test.skip(browserName === "webkit", "Safari has no forced-colours mode");
    await page.emulateMedia({ forcedColors: "active" });
    await FOCUS.find((f) => f.name === name)!.open(page);
    const looks = await page.locator(options).filter({ visible: true }).evaluateAll(
      (els, chosen) =>
        els.map((el) => {
          const s = getComputedStyle(el);
          return {
            chosen: el.matches(chosen),
            look: `${s.backgroundColor} ${s.borderBottomWidth}`,
            readable: s.backgroundColor !== s.color,
          };
        }),
      chosen,
    );
    const on = looks.filter((l) => l.chosen);
    const off = looks.filter((l) => !l.chosen);
    expect(on.length).toBeGreaterThan(0);
    expect(off.length).toBeGreaterThan(0);
    for (const l of on) {
      expect(l.readable).toBe(true);
      expect(off.map((o) => o.look)).not.toContain(l.look);
    }
  });
}

test("a progress bar has a name on every page that shows one", async ({
  page,
}) => {
  for (const path of [
    "/resize-image/",
    "/remove-exif/",
    "/flatten-pdf/",
    "/check-pdf-redaction/",
    "/redact-pdf/",
    "/webp-to-png/",
    "/tiff-to-jpg/",
    "/cr2-to-jpg/",
    "/rar-to-zip/",
    "/gif-compressor/",
    "/gif-to-frames/",
    "/gif-to-mp4/",
  ]) {
    await page.goto(path);
    const bars = await page.locator(".widget .bar").evaluateAll((all) =>
      all.map((bar) => ({
        role: bar.getAttribute("role"),
        now: bar.getAttribute("aria-valuenow"),
        name:
          bar.getAttribute("aria-label") ??
          document.getElementById(bar.getAttribute("aria-labelledby") ?? "")
            ?.textContent,
      })),
    );
    expect(bars.length, path).toBeGreaterThan(0);
    for (const bar of bars) {
      expect(bar.role, path).toBe("progressbar");
      expect(bar.now, path).toBe("0");
      expect(bar.name, path).toMatch(/\w/);
    }
  }
});

test("the bar's value follows the work on a PDF", async ({ page }) => {
  await openTool(page, "/flatten-pdf/");
  await page.locator('[data-el="file-input"]').setInputFiles({
    ...(await pdf()),
    buffer: Buffer.from(await makeTextPdf(4)),
  });
  await expect(page.locator('[data-panel="options"]')).toBeVisible();
  await page.locator('[data-el="proc-bar"]').evaluate((bar) => {
    const seen: string[] = ((window as never as { seen: string[] }).seen = []);
    new MutationObserver(() =>
      seen.push(bar.getAttribute("aria-valuenow")!),
    ).observe(bar, { attributes: true, attributeFilter: ["aria-valuenow"] });
  });
  await page.locator('[data-el="apply-btn"]').click();
  await expect(page.locator('[data-panel="done"]')).toBeVisible();
  const seen = await page.evaluate(
    () => (window as never as { seen: string[] }).seen,
  );
  expect(seen).toContain("50");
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
  "/sign-pdf/",
  "/flatten-pdf/",
  "/remove-metadata-from-pdf/",
  "/pdf-metadata-viewer/",
  "/extract-images-from-pdf/",
  "/check-pdf-redaction/",
  "/redact-pdf/",
]) {
  test(`${path}: Browse is the one control for choosing a file`, async ({
    page,
  }) => {
    await openTool(page, path);
    const zone = page.locator(".dropzone");
    await expect(zone).not.toHaveAttribute("role");
    await expect(zone).not.toHaveAttribute("tabindex");
    // The made-up statement is another way in, not another way to choose.
    const browse = zone
      .getByRole("button")
      .and(page.locator(":not(.example-btn)"));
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
