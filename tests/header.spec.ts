// The site header: the phone menu's order and the ways out of it.

import { expect, test, type Page } from "@playwright/test";

const toggle = (page: Page) => page.getByRole("button", { name: "Menu" });
const link = (page: Page, name: string) =>
  page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name });

test.describe("phone menu", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("Tab goes from the button into the links, and back", async ({
    page,
    browserName,
  }) => {
    // Safari only tabs to links with Option held, and so does its engine here.
    const tab = browserName === "webkit" ? "Alt+Tab" : "Tab";
    const back = browserName === "webkit" ? "Alt+Shift+Tab" : "Shift+Tab";
    await page.goto("/about/");
    await expect(link(page, "Redact PDF")).toBeHidden();

    await toggle(page).focus();
    await page.keyboard.press("Enter");
    await expect(toggle(page)).toHaveAttribute("aria-expanded", "true");
    await page.keyboard.press(tab);
    await expect(link(page, "Redact PDF")).toBeFocused();
    await page.keyboard.press(back);
    await expect(toggle(page)).toBeFocused();

    // Tabbing out of the end closes it, so it can't cover what has focus.
    for (let i = 0; i < 4; i++) await page.keyboard.press(tab);
    await expect(toggle(page)).toHaveAttribute("aria-expanded", "false");
  });

  test("Escape, a click outside and a wider window all close it", async ({
    page,
  }) => {
    await page.goto("/about/");
    await toggle(page).click();
    await link(page, "All tools").focus();
    await page.keyboard.press("Escape");
    await expect(toggle(page)).toHaveAttribute("aria-expanded", "false");
    await expect(toggle(page)).toBeFocused();

    await toggle(page).click();
    await expect(link(page, "Redact PDF")).toBeVisible();
    await page.mouse.click(200, 700);
    await expect(link(page, "Redact PDF")).toBeHidden();

    await toggle(page).click();
    await page.setViewportSize({ width: 900, height: 844 });
    await expect(toggle(page)).toBeHidden();
    await expect(link(page, "Redact PDF")).toBeVisible();
    // Closed by the resize itself, so it isn't still open on the way back.
    await expect(page.locator(".hdr")).not.toHaveClass(/is-open/);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(link(page, "Redact PDF")).toBeHidden();
  });
});
