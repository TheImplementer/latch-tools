// Outlook keeps an email as a list of numbered properties. A .msg file and a
// winmail.dat store that list differently but the numbers mean the same thing,
// so this is where both become an Email. Numbers from [MS-OXPROPS].

import { decodeText, isUtf8, localePage } from "./codepages";
import { extensionFor } from "./emlFile";
import { emptyEmail, safeName, type Address, type Attachment, type Email } from "./email";
import { unfoldRtf, unpackRtf } from "./rtf";

export const T = {
  INT16: 0x02,
  INT32: 0x03,
  BOOL: 0x0b,
  OBJECT: 0x0d,
  STRING8: 0x1e,
  UNICODE: 0x1f,
  TIME: 0x40,
  BINARY: 0x102,
};

export interface Value {
  type: number;
  bytes: Uint8Array;
}

/** One object's properties, with the code page its 8-bit strings are in. */
export class Props {
  private map = new Map<number, Value>();
  page?: number;

  set(id: number, type: number, bytes: Uint8Array) {
    // A Unicode copy of a string beats an 8-bit one.
    if (this.map.get(id)?.type === T.UNICODE) return;
    this.map.set(id, { type, bytes });
  }
  has(id: number) {
    return this.map.has(id);
  }
  bytes(id: number): Uint8Array | undefined {
    const v = this.map.get(id);
    return v?.type === T.BINARY || v?.type === T.OBJECT ? v.bytes : undefined;
  }
  /** Every 8-bit string but the HTML, as stored. */
  strings(): Uint8Array[] {
    return [...this.map].filter(([id, v]) => v.type === T.STRING8 && id !== 0x1013).map(([, v]) => v.bytes);
  }
  text(id: number, page = this.page): string {
    const v = this.map.get(id);
    if (!v) return "";
    if (v.type === T.UNICODE)
      return new TextDecoder("utf-16le").decode(v.bytes).replace(/\0+$/, "");
    if (v.type === T.STRING8) return decodeText(v.bytes, page).replace(/\0+$/, "");
    return "";
  }
  int(id: number): number | undefined {
    const v = this.map.get(id);
    if (!v || v.bytes.length < 2) return undefined;
    const d = new DataView(v.bytes.buffer, v.bytes.byteOffset, v.bytes.byteLength);
    if (v.type === T.INT16) return d.getInt16(0, true);
    if (v.type === T.INT32 && v.bytes.length >= 4) return d.getInt32(0, true);
    if (v.type === T.BOOL) return d.getUint16(0, true) ? 1 : 0;
    return undefined;
  }
  /** A FILETIME (tenths of a microsecond since 1601), as ISO 8601. */
  time(id: number): string {
    const v = this.map.get(id);
    if (v?.type !== T.TIME || v.bytes.length < 8) return "";
    const d = new DataView(v.bytes.buffer, v.bytes.byteOffset, 8);
    const ms = Number(d.getBigUint64(0, true) / 10000n) - 11644473600000;
    // Outlook writes a date in the year 4501 for "none".
    if (ms <= 0 || ms > 7e13) return "";
    return new Date(ms).toISOString();
  }
}

const OTHER_ITEM = /^IPM\.(?:Contact|Task|StickyNote|Activity|DistList)/i;

/** An address people would recognise. Exchange's own look like /O=ORG/OU=… */
const real = (s: string) => (/^[^\s@/]+@[^\s@]+$/.test(s.trim()) ? s.trim() : "");
const pick = (...all: string[]) => all.map(real).find(Boolean) ?? "";

function person(name: string, email: string): Address[] {
  const n = name.trim().replace(/^'(.*)'$/, "$1");
  if (!n && !email) return [];
  return [{ name: n.toLowerCase() === email.toLowerCase() ? "" : n, email }];
}

/**
 * The code page of a message's 8-bit strings. Outlook doesn't always say, and
 * 0x3fde is no answer by itself: it is what the HTML was sent in, often UTF-8,
 * while the strings beside it are in the code page of the sender's language.
 */
export function stringPage(p: Props): number | undefined {
  const stated = p.int(0x3ffd);
  if (stated !== undefined) return stated;
  const web = p.int(0x3fde);
  const locale = p.int(0x3ff1);
  const utf8 = web === 65001;
  // Other programs do write UTF-8 here, and it is hard to mistake.
  const accented = utf8 ? p.strings().filter((s) => s.some((b) => b > 127)) : [];
  if (accented.length && accented.every(isUtf8)) return web;
  // English says nothing: it is the setting people leave alone.
  const english = locale === undefined || (locale & 0x3ff) === 9;
  if (english) return utf8 ? 1252 : web;
  return localePage(locale);
}

export function emailFrom(p: Props, recipients: Props[], attachments: Attachment[]): Email {
  const email = emptyEmail();
  // Strings use the message's code page; the HTML names its own.
  p.page ??= stringPage(p);

  email.subject = p.text(0x0037) || p.text(0x0e1d);
  email.headers = p.text(0x007d).replace(/\r\n?/g, "\n").trim();
  email.from = person(
    p.text(0x0042) || p.text(0x0c1a),
    pick(p.text(0x5d02), p.text(0x5d01), p.text(0x0065), p.text(0x0c1f), headerAddress(email.headers)),
  );
  for (const r of recipients) {
    r.page ??= p.page;
    const who = person(
      r.text(0x3001) || r.text(0x5ff6),
      pick(r.text(0x39fe), r.text(0x3003), r.text(0x5ff7)),
    );
    const kind = (r.int(0x0c15) ?? 1) & 0xf;
    if (kind === 1) email.to.push(...who);
    else if (kind === 2) email.cc.push(...who);
    else if (kind === 3) email.bcc.push(...who);
  }
  // Drafts and some exports only keep the names as one line of text.
  const line = (id: number) =>
    p.text(id).split(";").flatMap((s) => person(s, pick(s)));
  if (!recipients.length) {
    email.to = line(0x0e04);
    email.cc = line(0x0e03);
    email.bcc = line(0x0e02);
  }
  email.date = p.time(0x0039) || p.time(0x0e06);

  const text = p.text(0x1000);
  const htmlBytes = p.bytes(0x1013);
  email.html = htmlBytes ? decodeHtml(htmlBytes, p.int(0x3fde)) : p.text(0x1013, p.int(0x3fde) ?? p.page);
  const packed = p.bytes(0x1009);
  if (!email.html && packed) {
    const { html, text: words, plain } = unfoldRtf(unpackRtf(packed));
    email.html = html;
    email.text = text || words;
    // Notes, contacts and tasks get a note of their own below.
    if (!html && !plain && email.text.trim() && !OTHER_ITEM.test(p.text(0x001a)))
      email.notes.push(
        "This email was written as Outlook Rich Text. All its words are here, but not the fonts, colours or pictures placed among them.",
      );
  } else email.text = text;
  email.attachments = attachments;

  const kind = p.text(0x001a);
  if (/^IPM\.Note\.SMIME$/i.test(kind))
    email.notes.push(
      "This email is encrypted, or wrapped in a digital signature. This tool can't open it, but Outlook can if it has the right certificate.",
    );
  else if (/^IPM\.(?:Appointment|Schedule)/i.test(kind))
    email.notes.push(
      "This is a calendar item. Its title and notes are shown, but not the meeting time or place.",
    );
  else if (OTHER_ITEM.test(kind))
    email.notes.push(
      "This is not an email but another kind of Outlook item, such as a contact or a task. Only its title and notes are shown.",
    );
  return email;
}

function headerAddress(headers: string): string {
  const from = /^From:(.*(?:\n[ \t].*)*)/im.exec(headers)?.[1] ?? "";
  return /<([^<>\s]+@[^<>\s]+)>/.exec(from)?.[1] ?? /[^\s<>"]+@[^\s<>"]+/.exec(from)?.[0] ?? "";
}

function decodeHtml(bytes: Uint8Array, page: number | undefined): string {
  if (page !== undefined) return decodeText(bytes, page).replace(/\0+$/, "");
  const start = decodeText(bytes.subarray(0, 2048), 1252);
  const named = /<meta[^>]+charset\s*=\s*["']?([\w-]+)/i.exec(start)?.[1];
  try {
    return new TextDecoder(named ?? "utf-8", { fatal: !named }).decode(bytes);
  } catch {
    return decodeText(bytes, 1252);
  }
}

/** How the attachment is held: PidTagAttachMethod. */
export const EMBEDDED_MESSAGE = 5;

/**
 * An attachment from its properties. `inner` is the email, when the attachment
 * is one. `fallback` is what older winmail.dat fields say.
 */
export function attachmentFrom(
  p: Props,
  number: number,
  inner?: Email,
  fallback: { name?: string; bytes?: Uint8Array } = {},
): Attachment {
  const method = p.int(0x3705);
  const type = p.text(0x370e) || "application/octet-stream";
  const cid = p.text(0x3712).replace(/^<|>$/g, "") || undefined;
  let name = safeName(
    p.text(0x3707) || fallback.name || p.text(0x3704) || p.text(0x3001),
    "",
  );
  if (inner) {
    name = name.replace(/\.msg$/i, "") || safeName(inner.subject, "") || `attached email ${number}`;
    return {
      name,
      type: "application/vnd.ms-outlook",
      cid,
      message: inner,
    };
  }
  if (!name) name = `attachment ${number}`;
  if (!/\.[^.\s]{1,10}$/.test(name)) name += extensionFor(type);

  const bytes = (method === 6 ? undefined : p.bytes(0x3701)) ?? fallback.bytes;
  if (bytes) return { name, type, cid, bytes };
  let problem = "The file isn't inside this email.";
  if (method === EMBEDDED_MESSAGE) problem = "This attached email couldn't be read.";
  else if (method === 6)
    problem = "This is a picture or document pasted in by another program, and it can't be saved as a file.";
  else if (method === 2 || method === 3 || method === 4 || method === 7)
    problem = "Only a link to this file was sent, not the file.";
  return { name, type, cid, problem };
}
