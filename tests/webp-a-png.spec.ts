// /webp-a-png/: the shared converter in Spanish, from choosing to resetting.

import { expect, test, type Page } from "@playwright/test";
import sharp from "sharp";
import {
  dropFiles,
  openConverter,
  save,
  twoTone,
  zipNames,
} from "./converter-suite";
import { downloadBytes, watchOrigins } from "./helpers";
import { expectStructuredDataMatches } from "./structured-data";

const PATH = "/webp-a-png/";
const webp = () => twoTone().webp({ lossless: true }).toBuffer();
const files = async (...names: string[]) => {
  const bytes = await webp();
  return names.map((name) => ({ name, bytes }));
};
const title = (page: Page) => page.locator("#widget-title");

test("one image, in Spanish from start to reset", async ({ page, baseURL }) => {
  const origins = watchOrigins(page, baseURL!);
  await openConverter(page, PATH);
  await expect(page.locator("html")).toHaveAttribute("lang", "es");
  await expect(title(page)).toHaveText("Convierte tus imágenes");
  await expect(page.locator("#dz-hint")).toHaveText(
    "Acepta .webp · hasta 10 archivos, 50 MB cada uno",
  );

  await dropFiles(page, await files("foto.webp"));
  await expect(title(page)).toHaveText("Imagen lista");
  await expect(page.locator("#batch-summary")).toContainText(
    "se descarga como PNG",
  );
  await page.getByRole("button", { name: "Convertir a PNG" }).click();
  await expect(page.locator("#done-title")).toHaveText(
    "¡Listo! 1 imagen convertida",
  );
  await expect(page.locator("#done-sub")).toContainText("Guardado como PNG");
  await expect(
    page.getByRole("button", { name: "Descargar PNG" }),
  ).toBeVisible();

  const download = await save(page, "#download-all-btn");
  expect(download.suggestedFilename()).toBe("foto.png");
  const meta = await sharp(
    Buffer.from(await downloadBytes(download)),
  ).metadata();
  expect([meta.format, meta.width, meta.height]).toEqual(["png", 96, 64]);
  await expect(page.locator("#save-note")).toHaveText(
    "Descarga iniciada: foto.png",
  );

  await page.getByRole("button", { name: "Convertir otra" }).click();
  await expect(title(page)).toHaveText("Convierte tus imágenes");
  await expect(
    page.getByRole("button", { name: "Seleccionar archivos" }),
  ).toBeFocused();
  origins.assertNoneOffOrigin();
});

test("several images, with the plurals and the ZIP", async ({ page }) => {
  await openConverter(page, PATH);
  await dropFiles(page, await files("uno.webp", "dos.webp"));
  await expect(title(page)).toHaveText("2 imágenes listas");
  await expect(page.locator("#batch-summary")).toContainText(
    "en total · se descarga como un único ZIP",
  );
  await page.getByRole("button", { name: "Convertir 2 imágenes a PNG" }).click();
  await expect(page.locator("#done-title")).toHaveText(
    "¡Listo! 2 imágenes convertidas",
  );
  await expect(
    page.getByRole("button", { name: "Descargar 2 PNG · ZIP" }),
  ).toBeVisible();

  const downloading = page.waitForEvent("download");
  await page.getByRole("button", { name: "Guardar dos.png" }).click();
  expect((await downloading).suggestedFilename()).toBe("dos.png");
  const zip = await save(page, "#download-all-btn");
  expect(zip.suggestedFilename()).toBe("webp-a-png.zip");
  expect(await zipNames(await downloadBytes(zip))).toEqual([
    "uno.png",
    "dos.png",
  ]);

  await page.getByRole("button", { name: "Convertir otra" }).click();
  await dropFiles(page, await files("uno.webp"));
  await expect(title(page)).toHaveText("Imagen lista");
});

test("errors and files left out are in Spanish", async ({ page }) => {
  await openConverter(page, PATH);
  await dropFiles(page, [{ name: "notas.txt", type: "text/plain" }]);
  await expect(page.locator("#err-title")).toHaveText(
    "Tipo de archivo no admitido",
  );
  await expect(page.locator("#err-message")).toHaveText(
    "Suelta un archivo .webp.",
  );
  await page.getByRole("button", { name: "Probar con otro archivo" }).click();

  const note = page.locator("#left-out");
  await dropFiles(page, [
    { name: "notas.txt", type: "text/plain" },
    ...(await files("buena.webp")),
  ]);
  await expect(note).toContainText("No se ha añadido 1 de 2 archivos.");
  await page.getByRole("button", { name: "Quitar buena.webp" }).click();

  await dropFiles(page, [
    { name: "notas.txt", type: "text/plain" },
    { name: "enorme.webp", size: 50 * 1024 * 1024 + 1 },
    { name: "rota.webp" },
    ...(await files("buena.webp")),
  ]);
  await expect(note).toContainText("No se han añadido 2 de 4 archivos.");
  await expect(note).toContainText("Más de 50 MB (1): enorme.webp");
  await page.locator("#convert-btn").click();
  await expect(page.locator("#err-title")).toHaveText(
    "No se pudo convertir rota.webp",
  );
  await expect(page.locator("#err-message")).toHaveText(
    "Parece estar dañado o no es una imagen WebP válida. Tus otras imágenes no se han visto afectadas.",
  );
  await page.getByRole("button", { name: "Quitar y continuar" }).click();
  await page.locator("#convert-btn").click();
  await expect(page.locator("#results-list .file-name")).toHaveText(
    "buena.png",
  );
});

test("clear areas stay clear", async ({ page }) => {
  await openConverter(page, PATH);
  const bytes = await sharp({
    create: {
      width: 40,
      height: 20,
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    },
  })
    .webp({ lossless: true })
    .toBuffer();
  await dropFiles(page, [{ name: "logo.webp", bytes }]);
  await page.locator("#convert-btn").click();
  await expect(page.locator("#state-done")).toBeVisible();
  const download = await save(page, "#download-all-btn");
  const stats = await sharp(
    Buffer.from(await downloadBytes(download)),
  ).stats();
  expect(stats.channels[3].max).toBe(0);
});

test("one image converts with the network gone, and a ZIP doesn't", async ({
  page,
}) => {
  await openConverter(page, PATH);
  await page.waitForLoadState("networkidle");
  await page.route(/^https?:/, (r) => r.abort());
  await dropFiles(page, await files("foto.webp"));
  await page.locator("#convert-btn").click();
  await expect(page.locator("#state-done")).toBeVisible();
  const download = await save(page, "#download-all-btn");
  expect(download.suggestedFilename()).toBe("foto.png");

  await page.locator("#convert-another-btn").click();
  await dropFiles(page, await files("uno.webp", "dos.webp"));
  await page.locator("#convert-btn").click();
  await page.locator("#download-all-btn").click();
  await expect(page.locator("#save-note")).toContainText(
    "No se pudo crear el ZIP",
  );
});

test("the page says what it does, and links to its English twin", async ({
  page,
}) => {
  const links = () =>
    page
      .locator('link[rel="alternate"][hreflang]')
      .evaluateAll((all) =>
        all
          .map((l) => `${l.getAttribute("hreflang")} ${l.getAttribute("href")}`)
          .sort(),
      );
  await page.goto("/webp-to-png/");
  const english = await links();
  await page.goto(PATH);
  expect(await links()).toEqual(english);
  expect(english).toEqual([
    "en https://latchtools.com/webp-to-png/",
    "es https://latchtools.com/webp-a-png/",
    "x-default https://latchtools.com/webp-to-png/",
  ]);
  await expectStructuredDataMatches(page);
  expect(await page.content()).not.toMatch(/Wi-Fi/i);

  const how = page.locator(".trust");
  await how.locator("summary").focus();
  await page.keyboard.press("Enter");
  await expect(how).toContainText("Cómo funciona");
  await expect(
    how.getByRole("link", { name: "Política de privacidad" }),
  ).toBeVisible();
  await expect(how).not.toContainText(/browser|How it works/);
});
