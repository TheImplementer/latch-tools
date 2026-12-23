// The body of an Outlook email is often only stored as compressed RTF, with the
// original HTML folded up inside it. This unpacks the RTF ([MS-OXRTFCP]) and
// unfolds the HTML or plain text ([MS-OXRTFEX]).

import { decodeText } from "./codepages";

const PRIMER =
  "{\\rtf1\\ansi\\mac\\deff0\\deftab720{\\fonttbl;}{\\f0\\fnil \\froman \\fswiss \\fmodern \\fscript \\fdecor MS Sans SerifSymbolArialTimes New RomanCourier{\\colortbl\\red0\\green0\\blue0\r\n\\par \\pard\\plain\\f0\\fs20\\b\\i\\u\\tab\\tx";
const MAX_RTF = 100 * 1024 * 1024;

export function unpackRtf(input: Uint8Array): Uint8Array {
  if (input.length < 16) return new Uint8Array();
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  const rawSize = Math.min(view.getUint32(4, true), MAX_RTF);
  const kind = view.getUint32(8, true);
  if (kind === 0x414c454d) return input.slice(16, 16 + rawSize); // "MELA": as is
  if (kind !== 0x75465a4c) return new Uint8Array(); // not "LZFu"

  const dict = new Uint8Array(4096);
  for (let i = 0; i < PRIMER.length; i++) dict[i] = PRIMER.charCodeAt(i);
  let write = PRIMER.length;
  const out = new Uint8Array(rawSize);
  let n = 0;
  const put = (b: number) => {
    if (n < rawSize) out[n++] = b;
    dict[write] = b;
    write = (write + 1) & 4095;
  };
  const end = Math.min(input.length, view.getUint32(0, true) + 4);
  let at = 16;
  while (at < end && n < rawSize) {
    const flags = input[at++];
    for (let bit = 0; bit < 8 && at < end; bit++) {
      if (!(flags & (1 << bit))) {
        put(input[at++]);
        continue;
      }
      if (at + 1 >= end) return out.subarray(0, n);
      const token = (input[at] << 8) | input[at + 1];
      at += 2;
      const from = token >> 4;
      if (from === write) return out.subarray(0, n);
      const length = (token & 15) + 2;
      for (let i = 0; i < length; i++) put(dict[(from + i) & 4095]);
    }
  }
  return out.subarray(0, n);
}

/** Groups that hold settings, pictures or the like, never words of the body. */
const SKIP = new Set(
  "fonttbl colortbl stylesheet info pict object objdata listtable listoverridetable rsidtbl generator xmlnstbl themedata colorschememapping datastore latentstyles header footer headerl headerr headerf footerl footerr footerf mhtmltag pntext pntxta pntxtb filetbl revtbl nonshppict".split(
    " ",
  ),
);
const SYMBOLS: Record<string, string> = {
  par: "\r\n",
  line: "\r\n",
  sect: "\r\n",
  page: "\r\n",
  row: "\r\n",
  cell: "\t",
  tab: "\t",
  lquote: "\u2018",
  rquote: "\u2019",
  ldblquote: "\u201c",
  rdblquote: "\u201d",
  bullet: "\u2022",
  endash: "\u2013",
  emdash: "\u2014",
  emspace: "\u2003",
  enspace: "\u2002",
  zwj: "\u200d",
  zwnj: "\u200c",
};
/** \fcharset numbers to code pages. */
const CHARSETS: Record<number, number> = {
  0: 1252, 77: 10000, 128: 932, 129: 949, 134: 936, 136: 950, 161: 1253, 162: 1254,
  163: 1258, 177: 1255, 178: 1256, 186: 1257, 204: 1251, 222: 874, 238: 1250,
};

interface State {
  skip: boolean;
  /** Inside \htmlrtf: RTF's own copy of what an HTML tag already says. */
  copy: boolean;
  /** Inside {\*\htmltag}: raw HTML. */
  tag: boolean;
  fonts: boolean;
  font: number;
  /** Characters to pass over after a \u, for readers without Unicode. */
  uc: number;
}

/**
 * The HTML folded into an RTF body, or else its words.
 * `html` is empty for an email that was written as rich text, or as plain text,
 * in which case `plain` is true and no formatting has been lost.
 */
export function unfoldRtf(rtf: Uint8Array): {
  html: string;
  text: string;
  plain: boolean;
} {
  const src = decodeText(rtf, 1252);
  if (!src.startsWith("{\\rtf")) return { html: "", text: "", plain: false };
  const intro = src.slice(0, 2000);
  const isHtml = /\\fromhtml1?(?![0-9])/.test(intro);

  const out: string[] = [];
  let page = Number(/\\ansicpg(\d+)/.exec(intro)?.[1] ?? 1252);
  const fontPages = new Map<number, number>();
  let s: State = { skip: false, copy: false, tag: false, fonts: false, font: -1, uc: 1 };
  const stack: State[] = [];
  let pending: number[] = []; // \'xx bytes, held so double-byte characters stay whole
  let passOver = 0;

  const flush = () => {
    if (!pending.length) return;
    // Text inside a tag is in the message's code page, whatever font is set.
    const cp = s.tag ? page : (fontPages.get(s.font) ?? page);
    out.push(decodeText(Uint8Array.from(pending), cp));
    pending = [];
  };
  const shown = () => !s.skip && !s.copy && !s.fonts;
  const emit = (t: string) => {
    if (!shown()) return;
    flush();
    out.push(t);
  };

  const token = /\\([a-z]+)(-?\d+)? ?|\\'([0-9a-f]{2})|\\([^a-z])|([{}])|([\r\n]+)|([^\\{}\r\n]+)/giy;
  let groupStart = false;
  for (let m = token.exec(src); m; m = token.exec(src)) {
    const [, word, num, hex, symbol, brace, newline, text] = m;
    const opening = groupStart;
    groupStart = false;
    if (brace === "{") {
      flush();
      passOver = 0;
      stack.push({ ...s });
      groupStart = true;
    } else if (brace === "}") {
      flush();
      passOver = 0;
      const back = stack.pop();
      if (!back) break;
      s = back;
      if (!stack.length) break; // the end of the document
    } else if (newline) {
      continue;
    } else if (hex) {
      if (passOver) passOver--;
      else if (shown()) pending.push(parseInt(hex, 16));
    } else if (text !== undefined) {
      let t = text;
      if (passOver) {
        const n = Math.min(passOver, t.length);
        passOver -= n;
        t = t.slice(n);
      }
      if (!t) continue;
      // Raw high bytes belong to the same code page as \'xx ones. They were
      // read as Windows-1252, so turn them back into bytes first.
      if (/[^\x00-\x7f]/.test(t)) {
        if (shown())
          for (let i = token.lastIndex - t.length; i < token.lastIndex; i++) pending.push(rtf[i]);
      } else emit(t);
    } else if (symbol) {
      if (symbol === "*") {
        // An optional group: skipped, unless it is one we know.
        const next = /\\([a-z]+)/iy;
        next.lastIndex = token.lastIndex;
        if (opening && next.exec(src)?.[1] !== "htmltag") s.skip = true;
      } else if (passOver) passOver--;
      else if (symbol === "~") emit("\u00a0");
      else if (symbol === "_") emit("\u2011");
      else if (symbol === "\r" || symbol === "\n") emit("\r\n");
      else if (symbol === "\\" || symbol === "{" || symbol === "}") emit(symbol);
    } else if (word) {
      const n = num === undefined ? undefined : Number(num);
      if (word === "u" && n !== undefined) {
        if (shown()) {
          flush();
          out.push(String.fromCharCode(n < 0 ? n + 65536 : n));
        }
        passOver = s.uc;
        continue;
      }
      passOver = 0;
      if (word === "uc") s.uc = n ?? 1;
      else if (word === "htmltag") {
        flush();
        s.tag = true;
      } else if (word === "htmlrtf") {
        flush();
        s.copy = isHtml && n !== 0;
      } else if (word === "ansicpg") page = n ?? page;
      else if (word === "fonttbl") s.fonts = true;
      else if (word === "f" && n !== undefined) {
        flush();
        s.font = n;
      } else if (word === "fcharset" && s.fonts) {
        const cp = CHARSETS[n ?? 0];
        if (cp) fontPages.set(s.font, cp);
      } else if (word === "bin" && n) token.lastIndex += n;
      else if (SKIP.has(word) && (opening || word === "mhtmltag" || word === "pict")) s.skip = true;
      else if (word in SYMBOLS && !(isHtml && s.tag && word !== "par" && word !== "tab"))
        emit(SYMBOLS[word]);
    }
  }
  flush();
  const all = out.join("");
  return isHtml
    ? { html: all, text: "", plain: false }
    : { html: "", text: all.trim(), plain: /\\fromtext(?![a-z0-9])/.test(intro) };
}
