// Windows code page numbers, as Outlook writes them, to the names TextDecoder
// knows. The browser has the tables, so none need to be bundled.

const NAMES: Record<number, string> = {
  874: "windows-874",
  932: "shift_jis",
  936: "gbk",
  949: "euc-kr",
  950: "big5",
  1200: "utf-16le",
  1201: "utf-16be",
  10000: "macintosh",
  20866: "koi8-r",
  20932: "euc-jp",
  21866: "koi8-u",
  50220: "iso-2022-jp",
  50221: "iso-2022-jp",
  50222: "iso-2022-jp",
  51932: "euc-jp",
  51936: "gbk",
  51949: "euc-kr",
  54936: "gb18030",
  65001: "utf-8",
};

export function charsetName(page: number | undefined): string {
  if (page === undefined) return "windows-1252";
  if (page >= 1250 && page <= 1258) return `windows-${page}`;
  if (page >= 28592 && page <= 28606) return `iso-8859-${page - 28590}`;
  return NAMES[page] ?? "windows-1252";
}

export function decodeText(bytes: Uint8Array, page: number | undefined): string {
  return new TextDecoder(charsetName(page)).decode(bytes);
}

/** The code page Windows uses for a language, by the low 10 bits of its id. */
const LANGUAGES: Record<number, number[]> = {
  874: [30],
  932: [17],
  949: [18],
  1250: [5, 14, 21, 24, 26, 27, 28, 36],
  1251: [2, 25, 34, 35, 47, 63, 64, 68, 80],
  1253: [8],
  1254: [31, 44, 67],
  1255: [13],
  1256: [1, 32, 41],
  1257: [37, 38, 39],
  1258: [42],
};

export function localePage(locale: number): number {
  const language = locale & 0x3ff;
  if (language === 4) return [0x0804, 0x1004].includes(locale & 0xffff) ? 936 : 950;
  // Serbian and Bosnian share a number with Croatian, but not always an alphabet.
  if ([0x0c1a, 0x1c1a, 0x201a].includes(locale & 0xffff)) return 1251;
  const page = Object.keys(LANGUAGES).find((p) => LANGUAGES[Number(p)].includes(language));
  return Number(page ?? 1252);
}

export function isUtf8(bytes: Uint8Array): boolean {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}
