// /rar-to-zip/. The archives are built in rar-fixtures.ts and only hold stored
// files. Compressed ones were checked against about 800 real archives by hand,
// which can't be kept in a public repo.

import { expect, test, type Page } from "@playwright/test";
import JSZip from "jszip";
import { makeRar, makeSplitRar } from "./rar-fixtures";
import { downloadBytes, openTool, watchOrigins } from "./helpers";

const PATH = "/rar-to-zip/";
const T = (s: string) => new TextEncoder().encode(s);
const BIG = new Uint8Array(3_000_000).map((_, i) => (i * 7919) >> 3);

const el = (page: Page, name: string) => page.locator(`[data-el="${name}"]`);
const panel = (page: Page, name: string) => page.locator(`[data-panel="${name}"]`);

async function choose(page: Page, ...files: [string, Uint8Array][]) {
  await el(page, "file-input").setInputFiles(
    files.map(([name, b]) => ({ name, mimeType: "", buffer: Buffer.from(b) })),
  );
}
async function convert(page: Page, ...files: [string, Uint8Array][]) {
  await choose(page, ...files);
  await el(page, "convert-btn").click();
}
async function download(page: Page) {
  const waiting = page.waitForEvent("download");
  await el(page, "download-btn").click();
  const d = await waiting;
  const zip = await JSZip.loadAsync(await downloadBytes(d), { checkCRC32: true });
  return { name: d.suggestedFilename(), zip };
}

test("a RAR becomes a ZIP with the same folders, names, dates and bytes", async ({ page, baseURL }) => {
  const origins = watchOrigins(page, baseURL!);
  await openTool(page, PATH);
  await expect(page).toHaveTitle("RAR to ZIP Converter, Free with No Upload · Latch Tools");
  await expect(page.locator("h1")).toHaveText("RAR to ZIP converter");
  const rar = makeRar([
    { name: "docs", directory: true },
    { name: "docs/héllo 日本.txt", data: T("hello ".repeat(200)) },
    { name: "run.sh", data: T("#!/bin/sh\necho hi"), mode: 0o100755 },
    { name: "empty.txt", data: new Uint8Array() },
    { name: "big.bin", data: BIG },
  ]);
  await choose(page, ["My files.rar", rar]);
  await expect(el(page, "file-name")).toHaveText("My files.rar");
  await expect(el(page, "file-size")).toHaveText("2.9 MB");
  await el(page, "convert-btn").click();
  await expect(panel(page, "done")).toBeVisible();
  await expect(el(page, "done-sub")).toContainText("4 files · 1 folder");
  await expect(el(page, "notes")).toBeHidden();
  await expect(el(page, "contents").locator("li")).toHaveCount(4);

  const { name, zip } = await download(page);
  expect(name).toBe("My files.zip");
  expect(Object.keys(zip.files)).toEqual(["docs/", "docs/héllo 日本.txt", "run.sh", "empty.txt", "big.bin"]);
  expect(await zip.file("docs/héllo 日本.txt")!.async("string")).toBe("hello ".repeat(200));
  expect(Buffer.from(await zip.file("big.bin")!.async("uint8array")).equals(Buffer.from(BIG))).toBe(true);
  expect(Number(zip.file("run.sh")!.unixPermissions) & 0o777).toBe(0o755);
  // Local time is written, as ZIP has no time zones. JSZip reads it back as UTC.
  const local = new Date(Date.UTC(2026, 11, 22, 10, 2));
  const offset = await page.evaluate((t) => new Date(t).getTimezoneOffset(), local.getTime());
  expect(zip.file("big.bin")!.date.getTime()).toBe(local.getTime() - offset * 60_000);
  origins.assertNoneOffOrigin();

  await el(page, "again-btn").click();
  await expect(panel(page, "drop")).toBeVisible();
});

test("a locked RAR asks for its password, says when it's wrong, then opens", async ({ page }) => {
  await openTool(page, PATH);
  await convert(page, ["locked.rar", makeRar([{ name: "a.txt", data: T("secret words"), password: "Pässw0rd" }])]);
  await expect(panel(page, "password")).toBeVisible();
  await expect(el(page, "pw-message")).toContainText("new ZIP won't have one");
  await el(page, "pw-input").fill("nope");
  await page.keyboard.press("Enter");
  await expect(el(page, "pw-message")).toContainText("didn't work");
  await el(page, "pw-input").fill("Pässw0rd");
  await page.keyboard.press("Enter");
  await expect(panel(page, "done")).toBeVisible();
  const { zip } = await download(page);
  expect(await zip.file("a.txt")!.async("string")).toBe("secret words");
  await el(page, "again-btn").click();
  await expect(el(page, "pw-input")).toHaveValue("");
});

test("files with another password are named, and the rest is saved", async ({ page }) => {
  await openTool(page, PATH);
  await convert(page, [
    "two.rar",
    makeRar([
      { name: "open.txt", data: T("open") },
      { name: "one.txt", data: T("one"), password: "first" },
      { name: "two.txt", data: T("two"), password: "second" },
      { name: "last.txt", data: T("last") },
    ]),
  ]);
  await el(page, "pw-input").fill("first");
  await page.keyboard.press("Enter");
  await expect(el(page, "notes")).toContainText("1 locked file is missing from the ZIP");
  await expect(el(page, "notes")).toContainText("two.txt");
  const { zip } = await download(page);
  expect(Object.keys(zip.files)).toEqual(["open.txt", "one.txt", "last.txt"]);
});

test("a file stored as a copy of another comes out whole", async ({ page }) => {
  await openTool(page, PATH);
  await convert(page, [
    "copies.exe",
    makeRar([
      { name: "a/photo.bin", data: BIG },
      { name: "b/photo.bin", data: BIG, copyOf: "a/photo.bin" },
      { name: "c.txt", data: T("c") },
    ]),
  ]);
  await expect(panel(page, "done")).toBeVisible();
  await expect(el(page, "notes")).toBeHidden();
  const { name, zip } = await download(page);
  expect(name).toBe("copies.zip");
  expect(Object.keys(zip.files)).toEqual(["a/photo.bin", "b/photo.bin", "c.txt"]);
  expect(Buffer.from(await zip.file("b/photo.bin")!.async("uint8array")).equals(Buffer.from(BIG))).toBe(true);
});

test("a split archive needs all its parts, and names a missing one", async ({ page }) => {
  await openTool(page, PATH);
  const parts = makeSplitRar({ name: "big.bin", data: BIG }, 3, [{ name: "end.txt", data: T("end") }]).map(
    (b, i): [string, Uint8Array] => [`set.part${i + 1}.rar`, b],
  );
  await convert(page, parts[0], parts[2]);
  await expect(el(page, "err-message")).toContainText("“set.part2.rar” is missing");
  await el(page, "retry-btn").click();
  // The last part also holds a whole file, which must not hide what's missing.
  for (const later of [parts[1], parts[2]]) {
    await convert(page, later);
    await expect(el(page, "err-message")).toContainText("the first part is missing");
    await el(page, "retry-btn").click();
  }

  await choose(page, parts[2], parts[0], parts[1], ["other.rar", makeRar([])]);
  await expect(el(page, "file-size")).toHaveText("3 parts · 2.9 MB");
  await expect(el(page, "left-out")).toContainText("the other file was left out");
  await el(page, "convert-btn").click();
  await expect(panel(page, "done")).toBeVisible();
  const { name, zip } = await download(page);
  expect(name).toBe("set.zip");
  expect(Buffer.from(await zip.file("big.bin")!.async("uint8array")).equals(Buffer.from(BIG))).toBe(true);
});

test("damaged files are named and left out, and the rest is saved", async ({ page }) => {
  await openTool(page, PATH);
  await convert(page, [
    "half.rar",
    makeRar([
      { name: "a.txt", data: T("a") },
      { name: "bad.txt", data: T("bad"), damaged: true },
      { name: "c.txt", data: T("c") },
    ]),
  ]);
  await expect(el(page, "notes")).toContainText("1 file could not be unpacked");
  await expect(el(page, "notes")).toContainText("bad.txt");
  expect(Object.keys((await download(page)).zip.files)).toEqual(["a.txt", "c.txt"]);
});

test("no name can climb out of the folder, and repeated names are kept apart", async ({ page }) => {
  await openTool(page, PATH);
  await convert(page, [
    "odd.rar",
    makeRar([
      { name: "../../up.txt", data: T("up") },
      { name: "/root.txt", data: T("root") },
      { name: "<img src=x onerror=alert(1)>.txt", data: T("html") },
      { name: "same.txt", data: T("one") },
      { name: "same.txt", data: T("two") },
    ]),
  ]);
  await expect(panel(page, "done")).toBeVisible();
  await expect(el(page, "contents").locator("img")).toHaveCount(0);
  const { zip } = await download(page);
  expect(Object.keys(zip.files)).toEqual([
    "up.txt",
    "root.txt",
    "<img src=x onerror=alert(1)>.txt",
    "same.txt",
    "same (2).txt",
  ]);
});

test("a CBR comes out as a CBZ", async ({ page }) => {
  await openTool(page, PATH);
  await choose(page, ["comic.cbr", makeRar([{ name: "01.jpg", data: T("not really") }])]);
  await expect(el(page, "convert-label")).toHaveText("Convert to CBZ");
  await el(page, "convert-btn").click();
  await expect(panel(page, "done")).toBeVisible();
  expect((await download(page)).name).toBe("comic.cbz");
});

test("files that can't be converted get a plain answer", async ({ page }) => {
  await openTool(page, PATH);
  const zip = await new JSZip().file("a.txt", "a").generateAsync({ type: "uint8array" });
  const whole = makeRar([{ name: "a.bin", data: BIG }]);
  const cases: [Uint8Array, string][] = [
    [zip, "already a ZIP file"],
    [T("<!DOCTYPE html><title>404</title>"), "This is a web page"],
    [new Uint8Array(), "This file is empty"],
    [T("just some words, long enough to look at"), "isn't a RAR archive"],
    [new Uint8Array([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c, 0, 4]), "This is a 7z archive"],
    [whole.slice(0, 1_000_000), "Nothing in this archive could be unpacked"],
    [makeRar([]), "there are no files in it"],
  ];
  for (const [bytes, says] of cases) {
    await convert(page, ["x.rar", bytes]);
    await expect(el(page, "err-message")).toContainText(says);
    await el(page, "retry-btn").click();
  }
});
