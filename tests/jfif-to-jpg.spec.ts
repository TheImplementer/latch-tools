// /jfif-to-jpg/: a JPEG under a .jfif, .jif or .jpe name comes out as .jpg.

import { expect, test } from "@playwright/test";
import {
  describeConverter,
  dropFiles,
  openConverter,
  save,
  twoTone,
  zipNames,
} from "./converter-suite";
import { downloadBytes } from "./helpers";

const PATH = "/jfif-to-jpg/";
const jpeg = () => twoTone().jpeg({ quality: 95 }).toBuffer();

describeConverter({
  path: PATH,
  // No MIME type: Windows often has none for .jfif, so the name has to do.
  file: {
    name: "holiday.photo.jfif",
    mimeType: "",
    buffer: jpeg,
  },
  saves: "holiday.photo.jpg",
  format: "jpeg",
  zipName: "jfif-to-jpg.zip",
  ext: ".jfif",
  outExt: ".jpg",
  quality: 92,
});

test("sample.jif and sample.jfif give two files, not one", async ({ page }) => {
  await openConverter(page, PATH);
  const bytes = await jpeg();
  await dropFiles(page, [
    { name: "sample.jif", bytes },
    { name: "sample.jfif", bytes },
  ]);
  await page.locator("#convert-btn").click();
  const names = ["sample.jpg", "sample (2).jpg"];
  await expect(page.locator("#results-list .file-name")).toHaveText(names);
  const zip = await save(page, "#download-all-btn");
  expect(await zipNames(await downloadBytes(zip))).toEqual(names);
});

test("a .jpg is accepted too and keeps its name", async ({ page }) => {
  await openConverter(page, PATH);
  await dropFiles(page, [
    { name: "photo.jpg", type: "image/jpeg", bytes: await jpeg() },
  ]);
  await page.locator("#convert-btn").click();
  await expect(page.locator("#results-list .file-name")).toHaveText(
    "photo.jpg",
  );
});
