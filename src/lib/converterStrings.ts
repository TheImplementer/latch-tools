// Every sentence the converter widget can show, one function per language.
//
// These run at build time in ConverterWidget.astro. The page ships only its own
// finished set, as JSON, so everything here has to be plain data: {name}, {n}
// and the like are filled in by the controller. To translate, add a function
// with the same return type and TypeScript will list what's missing.

import type { LeftOutWords } from "./leftOut";
import { LOAD_FAILED_MESSAGE, LOAD_FAILED_TITLE } from "./loadPart";

export interface Plural {
  one: string;
  other: string;
}

export interface ConverterStrings {
  // Start
  start: string;
  dropIdle: string;
  dropOver: string;
  or: string;
  browse: string;
  hint: string;
  // Files chosen
  ready: Plural;
  listLabel: string;
  /** {name} */
  remove: string;
  /** {size} */
  summary: Plural;
  convert: Plural;
  /** {n} left out of {total} */
  leftOut: Plural;
  reasonType: string;
  reasonSize: string;
  reasonDuplicate: string;
  reasonLimit: string;
  /** Only where a page converts both ways. */
  reasonMixed: string;
  /** {n} */
  andMore: string;
  // Options
  quality: string;
  qualityHigh: string;
  qualityGood: string;
  qualitySmall: string;
  scaleLow: string;
  scaleHigh: string;
  background: string;
  // Working
  converting: string;
  convertingTitle: string;
  /** While the page's own code is downloading, before the first file. */
  preparing: string;
  /** {i} {total} {name} */
  progress: string;
  cancel: string;
  // Results
  saveHeading: string;
  done: Plural;
  savedAs: string;
  /** {n} */
  smaller: string;
  resultsLabel: string;
  save: string;
  /** {name} */
  saveName: string;
  again: string;
  download: Plural;
  /** {n} percent */
  packing: string;
  /** {name} */
  downloadStarted: string;
  zipNotLoaded: string;
  zipFailed: string;
  // Errors
  errorHeading: string;
  unsupportedTitle: string;
  unsupported: string;
  tooLargeTitle: string;
  tooLarge: Plural;
  noneUsableTitle: string;
  noneUsable: string;
  /** {name} */
  failedTitle: string;
  /** {name} */
  damaged: string;
  /** {name} */
  cantSave: string;
  othersFine: string;
  notLoadedTitle: string;
  notLoaded: string;
  originalSafe: string;
  details: string;
  removeAndContinue: string;
  tryAnother: string;
  reload: string;
}

export interface Wording {
  from: string;
  to: string;
  /** With the dot, main one first: [".jfif", ".jif"]. */
  extensions: string[];
  maxFiles: number;
  maxMB: number;
}

const list = (items: string[], word: string) =>
  items.length < 3
    ? items.join(` ${word} `)
    : `${items.slice(0, -1).join(", ")} ${word} ${items.at(-1)}`;

/** Why a file was left out, for any tool with a list. `type` is for the wrong kind. */
export const leftOutWords = (
  type: string,
  maxFiles: number,
  maxMB: number,
): LeftOutWords => ({
  leftOut: {
    one: "{n} of {total} files was left out",
    other: "{n} of {total} files were left out",
  },
  reasonType: type,
  reasonSize: `Over ${maxMB} MB`,
  reasonDuplicate: "The same file chosen twice",
  reasonLimit: `Over the limit of ${maxFiles} at a time`,
  reasonMixed: "A different type from the first file",
  andMore: "and {n} more",
});

/**
 * What EarlyFiles.astro says while a tool is still loading, and by any message
 * that part of it didn't load.
 */
export interface EarlyStrings {
  gettingReady: string;
  notLoadedTitle: string;
  /** Before a file has been opened. */
  notLoaded: string;
  /** How the tool's own message begins, once one has. */
  message: string;
  reload: string;
  reloading: string;
  notConnected: string;
}

export const earlyStrings: Record<"en" | "es", EarlyStrings> = {
  en: {
    gettingReady: "Getting the tool ready…",
    notLoadedTitle: LOAD_FAILED_TITLE,
    notLoaded:
      "It has to download some code before it can open a file, and that didn't work. Check your connection and reload the page.",
    message: LOAD_FAILED_MESSAGE,
    reload: "Reload the page",
    reloading: "Reloading…",
    notConnected: "Still not connected. Try the reload again",
  },
  es: {
    gettingReady: "Preparando la herramienta…",
    notLoadedTitle: "Una parte de la herramienta no se cargó",
    notLoaded:
      "Necesita descargar código antes de poder abrir un archivo, y eso no funcionó. Comprueba tu conexión y recarga la página.",
    message:
      "Tu archivo está bien. La herramienta necesita descargar código la primera vez que la usas, y eso no funcionó. Comprueba tu conexión, recarga la página e inténtalo de nuevo.",
    reload: "Recargar la página",
    reloading: "Recargando…",
    notConnected: "Sigue sin haber conexión. Vuelve a intentarlo",
  },
};

export function english(
  { from, to, extensions, maxFiles, maxMB }: Wording,
  noun: "image" | "photo" = "image",
): ConverterStrings {
  const accepts =
    extensions.length < 3 ? list(extensions, "and") : extensions.join(", ");
  const wanted = extensions.length < 3 ? list(extensions, "or") : extensions[0];
  const Noun = noun[0].toUpperCase() + noun.slice(1);
  return {
    start: `Convert your ${noun}s`,
    dropIdle: `Drag & drop your ${from} ${noun}s`,
    dropOver: `Drop to add your ${noun}s`,
    or: "or",
    browse: "Browse files",
    hint: `Accepts ${accepts} · up to ${maxFiles} files, ${maxMB} MB each`,

    ready: { one: `${Noun} ready`, other: `{n} ${noun}s ready` },
    listLabel: `Selected ${noun}s`,
    remove: "Remove {name}",
    summary: {
      one: `{size} · downloads as ${/^A/.test(to) ? "an" : "a"} ${to}`,
      other: "{size} total · downloads as a single ZIP",
    },
    convert: {
      one: `Convert to ${to}`,
      other: `Convert {n} ${noun}s to ${to}`,
    },
    ...leftOutWords(`Not a ${list(extensions, "or")} file`, maxFiles, maxMB),

    quality: "Quality",
    qualityHigh: "high quality",
    qualityGood: "good quality",
    qualitySmall: "smaller file",
    scaleLow: "Smaller file",
    scaleHigh: "Best quality",
    background: "Transparent areas filled with",

    converting: "Converting…",
    convertingTitle: `Converting your ${noun}s`,
    preparing: "Getting the converter ready…",
    progress: "{i} of {total} · {name}",
    cancel: "Cancel",

    saveHeading: "Ready to download",
    done: {
      one: `Done. 1 ${noun} converted`,
      other: `Done. {n} ${noun}s converted`,
    },
    savedAs: `Saved as ${to}`,
    smaller: "{n}% smaller",
    resultsLabel: "Converted files",
    save: "Save",
    saveName: "Save {name}",
    again: "Convert another",
    download: { one: `Download ${to}`, other: `Download {n} ${to}s · ZIP` },
    packing: "Making the ZIP… {n}%",
    downloadStarted: "Download started: {name}",
    zipNotLoaded:
      "The ZIP couldn't be made because part of this tool didn't download. Your converted files are still here, so save them one at a time instead.",
    zipFailed:
      "The ZIP couldn't be made. Your converted files are still here, so save them one at a time instead.",

    errorHeading: "Something went wrong",
    unsupportedTitle: "Unsupported file type",
    unsupported: `Please drop a ${wanted} ${noun === "photo" ? "photo" : "file"}.`,
    tooLargeTitle: "File too large",
    tooLarge: {
      one: `{name} must be under ${maxMB} MB.`,
      other: `Each file must be under ${maxMB} MB.`,
    },
    noneUsableTitle: "Those files can't be converted here",
    noneUsable: "None of them could be added.",
    failedTitle: "Couldn't convert {name}",
    damaged: `It looks damaged or isn't a valid ${from} image.`,
    cantSave: `The ${noun} opened, but this browser couldn't save it as ${to}. A very large ${noun} can use up the memory it has.`,
    othersFine: `Your other ${noun}s are unaffected.`,
    notLoadedTitle: LOAD_FAILED_TITLE,
    notLoaded: LOAD_FAILED_MESSAGE,
    originalSafe: "The original file has not been changed.",
    details: "Technical details",
    removeAndContinue: "Remove & continue",
    tryAnother: "Try another file",
    reload: earlyStrings.en.reload,
  };
}

export function spanish({
  from,
  to,
  extensions,
  maxFiles,
  maxMB,
}: Wording): ConverterStrings {
  return {
    start: "Convierte tus imágenes",
    dropIdle: `Arrastra y suelta tus imágenes ${from}`,
    dropOver: "Suelta para añadir tus imágenes",
    or: "o",
    browse: "Seleccionar archivos",
    hint: `Acepta ${list(extensions, "y")} · hasta ${maxFiles} archivos, ${maxMB} MB cada uno`,

    ready: { one: "Imagen lista", other: "{n} imágenes listas" },
    listLabel: "Imágenes seleccionadas",
    remove: "Quitar {name}",
    summary: {
      one: `{size} · se descarga como ${to}`,
      other: "{size} en total · se descarga como un único ZIP",
    },
    convert: {
      one: `Convertir a ${to}`,
      other: `Convertir {n} imágenes a ${to}`,
    },
    leftOut: {
      one: "No se ha añadido {n} de {total} archivos",
      other: "No se han añadido {n} de {total} archivos",
    },
    reasonType: `No es un archivo ${list(extensions, "o")}`,
    reasonSize: `Más de ${maxMB} MB`,
    reasonDuplicate: "El mismo archivo elegido dos veces",
    reasonLimit: `Por encima del límite de ${maxFiles} a la vez`,
    reasonMixed: "De un tipo distinto al del primer archivo",
    andMore: "y {n} más",

    quality: "Calidad",
    qualityHigh: "calidad alta",
    qualityGood: "buena calidad",
    qualitySmall: "archivo más pequeño",
    scaleLow: "Archivo más pequeño",
    scaleHigh: "Mejor calidad",
    background: "Color para las zonas transparentes",

    converting: "Convirtiendo…",
    convertingTitle: "Convirtiendo tus imágenes",
    preparing: "Preparando el convertidor…",
    progress: "{i} de {total} · {name}",
    cancel: "Cancelar",

    saveHeading: "Listo para descargar",
    done: {
      one: "¡Listo! 1 imagen convertida",
      other: "¡Listo! {n} imágenes convertidas",
    },
    savedAs: `Guardado como ${to}`,
    smaller: "{n}% más pequeño",
    resultsLabel: "Archivos convertidos",
    save: "Guardar",
    saveName: "Guardar {name}",
    again: "Convertir otra",
    download: { one: `Descargar ${to}`, other: `Descargar {n} ${to} · ZIP` },
    packing: "Creando el ZIP… {n}%",
    downloadStarted: "Descarga iniciada: {name}",
    zipNotLoaded:
      "No se pudo crear el ZIP porque una parte de la herramienta no se descargó. Tus archivos convertidos siguen aquí, así que guárdalos uno a uno.",
    zipFailed:
      "No se pudo crear el ZIP. Tus archivos convertidos siguen aquí, así que guárdalos uno a uno.",

    errorHeading: "Algo salió mal",
    unsupportedTitle: "Tipo de archivo no admitido",
    unsupported: `Suelta un archivo ${list(extensions, "o")}.`,
    tooLargeTitle: "Archivo demasiado grande",
    tooLarge: {
      one: `{name} debe pesar menos de ${maxMB} MB.`,
      other: `Cada archivo debe pesar menos de ${maxMB} MB.`,
    },
    noneUsableTitle: "Esos archivos no se pueden convertir aquí",
    noneUsable: "No se pudo añadir ninguno.",
    failedTitle: "No se pudo convertir {name}",
    damaged: `Parece estar dañado o no es una imagen ${from} válida.`,
    cantSave: `La imagen se abrió, pero este navegador no pudo guardarla como ${to}. Una imagen muy grande puede agotar la memoria disponible.`,
    othersFine: "Tus otras imágenes no se han visto afectadas.",
    notLoadedTitle: earlyStrings.es.notLoadedTitle,
    notLoaded: earlyStrings.es.message,
    originalSafe: "El archivo original no se ha modificado.",
    details: "Detalles técnicos",
    removeAndContinue: "Quitar y continuar",
    tryAnother: "Probar con otro archivo",
    reload: earlyStrings.es.reload,
  };
}
