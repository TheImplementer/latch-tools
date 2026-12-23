// The redaction tools when part of their own code can't be downloaded. None of
// it is the file's fault, and none of it may cost boxes already drawn.

import { expect, test, type Page } from "@playwright/test";
import {
  SECRET,
  SECRET_RECT,
  extractText,
  makeTestPng,
  makeTextPdf,
} from "./fixtures";
import { downloadBytes, dragBox, openTool } from "./helpers";

const el = (page: Page, name: string) => page.locator(`[data-el="${name}"]`);
const panel = (page: Page, name: string) =>
  page.locator(`[data-panel="${name}"]`);
const pdf = async () => ({
  name: "report.pdf",
  mimeType: "application/pdf",
  buffer: Buffer.from(await makeTextPdf(2)),
});
const png = async () => ({
  name: "photo.png",
  mimeType: "image/png",
  buffer: Buffer.from(makeTestPng()),
});
const HTTP = /^https?:/;
// Not setOffline(): in WebKit that also blocks blob: URLs, which being offline
// doesn't do.
const cutOff = (page: Page) => page.route(HTTP, (r) => r.abort());

test("offline, a good PDF isn't called damaged, and reloading fixes it", async ({
  page,
}) => {
  await openTool(page, "/redact-bank-statement/");
  await cutOff(page);
  await el(page, "file-input").setInputFiles(await pdf());
  await expect(el(page, "err-title")).toHaveText(
    "Part of this tool didn't load",
  );
  await expect(el(page, "err-title")).toBeFocused();
  await expect(el(page, "err-message")).toContainText("Your file is fine");

  // Another file would fail the same way, so that isn't what's offered.
  const reload = page.getByRole("button", { name: "Reload the page" });
  // One button, not the editor's and the shared one side by side.
  await expect(reload).toHaveCount(1);
  await expect(reload).toBeVisible();
  await expect(
    panel(page, "error").getByRole("button", { name: "Try another file" }),
  ).toBeHidden();
  // Still offline: the tool stays, rather than the browser's error page.
  await reload.click();
  await expect(el(page, "err-message")).toContainText("still no connection");

  await page.unroute(HTTP);
  await Promise.all([page.waitForEvent("load"), reload.click()]);
  await page.locator('[data-ready="true"]').waitFor({ state: "attached" });
  await el(page, "file-input").setInputFiles(await pdf());
  await expect(panel(page, "editor")).toBeVisible();
});

for (const [what, url] of [
  ["the PDF reader's worker", /pdf\.worker/],
  // Everything asked for after the page itself, one file at a time.
  ["the PDF writer", /\/_astro\/index\.[^/]*\.js/],
] as const) {
  test(`losing only ${what} is found when the file is opened`, async ({
    page,
  }) => {
    await openTool(page, "/redact-pdf/");
    let blocked = 0;
    await page.route(url, (r) => {
      blocked++;
      return r.abort();
    });
    await el(page, "file-input").setInputFiles(await pdf());
    await expect(el(page, "err-title")).toHaveText(
      "Part of this tool didn't load",
    );
    expect(blocked, "the part was asked for").toBeGreaterThan(0);
  });
}

test("a damaged PDF keeps its own message", async ({ page }) => {
  await openTool(page, "/redact-pdf/");
  await el(page, "file-input").setInputFiles({
    name: "bad.pdf",
    mimeType: "application/pdf",
    buffer: Buffer.from("not a pdf at all"),
  });
  await expect(el(page, "err-title")).toHaveText("We couldn't open that PDF");
  await expect(
    panel(page, "error").getByRole("button", { name: "Try another file" }),
  ).toBeVisible();
  await expect(el(page, "reload-btn")).toBeHidden();
});

test("once a PDF is open, losing the connection doesn't stop the export", async ({
  page,
}) => {
  await openTool(page, "/redact-pdf/");
  await el(page, "file-input").setInputFiles(await pdf());
  await expect(panel(page, "editor")).toBeVisible();
  await cutOff(page);
  await dragBox(page, el(page, "stage"), SECRET_RECT);
  await el(page, "apply-btn").click();
  await expect(panel(page, "done")).toBeVisible();
  const [d] = await Promise.all([
    page.waitForEvent("download"),
    el(page, "download-btn").click(),
  ]);
  expect((await extractText(await downloadBytes(d))).join("")).not.toContain(
    SECRET,
  );
});

for (const [path, make] of [
  ["/redact-pdf/", pdf],
  ["/redact-image/", png],
] as const) {
  test(`${path} keeps a file dropped before the tool has loaded`, async ({
    page,
  }) => {
    let open = () => {};
    const gate = new Promise<void>((resolve) => (open = resolve));
    await page.route(/\/_astro\/.*\.js/, async (r) => {
      await gate;
      await r.continue();
    });
    await page.goto(path, { waitUntil: "commit" });
    await page.locator(".dropzone").waitFor();
    const made = await make();
    const held = await page.evaluate(
      ({ name, type, b64 }) => {
        const raw = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
        const data = new DataTransfer();
        data.items.add(new File([raw], name, { type }));
        const drop = new DragEvent("drop", {
          bubbles: true,
          cancelable: true,
          dataTransfer: data,
        });
        document.querySelector(".dropzone")!.dispatchEvent(drop);
        return drop.defaultPrevented;
      },
      {
        name: made.name,
        type: made.mimeType,
        b64: made.buffer.toString("base64"),
      },
    );
    // Not cancelling the drop makes the browser leave the page for the file.
    expect(held).toBe(true);
    await expect(page.locator('[data-ready="true"]')).toHaveCount(0);
    open();
    await expect(panel(page, "editor")).toBeVisible();
  });

  test(`${path} says so when the tool itself doesn't load`, async ({
    page,
  }) => {
    await page.route(/\/_astro\/.*\.js/, (r) => r.abort());
    await page.goto(path);
    await expect(page.locator('[data-early="failed"]')).toContainText(
      "Part of this tool didn't load",
    );
    await expect(page.locator(".dropzone")).toBeHidden();
  });
}
