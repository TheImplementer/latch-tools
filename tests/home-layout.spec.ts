// The order of the homepage, and the parts of the frame every page shares.

import { expect, test } from "@playwright/test";

test("on a phone the example comes before the directory, and both are close", async ({
  page,
}) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto("/");
  const top = (sel: string) =>
    page.locator(sel).evaluate((el) => el.getBoundingClientRect().top);
  expect(await top("figure.cmp")).toBeLessThan(await top("#tools"));

  // Both outcomes are text on the page, not something to discover by selecting.
  const example = page.locator("figure.cmp");
  await expect(example).toContainText("Account holder: Jane Example");
  await expect(example).toContainText("Copying the text gives nothing");
  await expect(example).toContainText("illustration");

  // It was 11,216px. Leave room to grow, not to double.
  const height = await page.evaluate(
    () => document.documentElement.scrollHeight,
  );
  expect(height).toBeLessThan(6000);
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
});

for (const hash of ["redact", "how", "tools"]) {
  test(`/#${hash} lands below the sticky header`, async ({ page }) => {
    await page.goto(`/#${hash}`);
    const header = (await page.locator(".hdr").boundingBox())!;
    await expect
      .poll(async () => (await page.locator(`#${hash}`).boundingBox())!.y)
      .toBeGreaterThanOrEqual(header.y + header.height);
    await expect(page.locator(`#${hash} :is(h2, h3)`).first()).toBeInViewport();
  });
}

for (const path of ["/", "/redact-pdf/", "/webp-a-png/", "/about/", "/nope/"]) {
  test(`${path}: the first Tab offers a way past the header`, async ({
    page,
    browserName,
  }) => {
    const tab = browserName === "webkit" ? "Alt+Tab" : "Tab";
    await page.goto(path);
    await expect(page.locator("#main-content")).toHaveCount(1);
    await page.keyboard.press(tab);
    const skip = page.locator(".skip-link");
    await expect(skip).toBeFocused();
    await expect(skip).toBeInViewport();
    await page.keyboard.press("Enter");
    await expect(page.locator("#main-content")).toBeFocused();
    // The next stop is in the page, not back in the header.
    await page.keyboard.press(tab);
    const inHeader = await page.evaluate(
      () => !!document.activeElement?.closest(".hdr, .skip-link"),
    );
    expect(inHeader).toBe(false);
  });
}

for (const path of ["/redact-pdf/", "/webp-a-png/"]) {
  test(`${path}: the breadcrumb opens the tool directory`, async ({ page }) => {
    await page.goto(path);
    await page.locator(".crumb a").click();
    await expect(page).toHaveURL(/\/#tools$/);
    const header = (await page.locator(".hdr").boundingBox())!;
    await expect
      .poll(async () => (await page.locator("#tools").boundingBox())!.y)
      .toBeGreaterThanOrEqual(header.y + header.height);
    await expect(page.locator("#tools-title")).toBeInViewport();
  });
}

// These still use the header's placeholder instead of a main, and carry their
// own h4 steps.
const PENDING = [
  "gif-compressor",
  "gif-speed-changer",
  "gif-to-frames",
  "gif-to-mp4",
  "remove-exif",
  "resize-image",
];

test("every page has one main for the skip link, and no heading skips a level", async ({
  page,
  request,
}) => {
  const sitemap = await (await request.get("/sitemap-0.xml")).text();
  const paths = [...sitemap.matchAll(/<loc>[^<]*?\.com([^<]*)<\/loc>/g)].map(
    (m) => m[1],
  );
  expect(paths.length).toBeGreaterThan(50);

  for (const path of [...paths, "/no-such-page/"]) {
    await page.goto(path, { waitUntil: "domcontentloaded" });
    await expect(page.locator("#main-content"), path).toHaveCount(1);
    if (PENDING.some((name) => path === `/${name}/`)) continue;

    await expect(page.locator("main"), path).toHaveCount(1);
    await expect(
      page.locator('main#main-content[tabindex="-1"]'),
      path,
    ).toHaveCount(1);
    // Only what is on show: panels that open later aren't in the outline yet.
    const levels = await page
      .locator("h1, h2, h3, h4, h5, h6")
      .evaluateAll((els) =>
        els
          .filter((el) => el.getClientRects().length > 0)
          .map((el) => Number(el.tagName[1])),
      );
    levels.forEach((level, i) => {
      if (i)
        expect(
          level - levels[i - 1],
          `${path}: ${levels.join(" ")}`,
        ).toBeLessThanOrEqual(1);
    });
  }
});
