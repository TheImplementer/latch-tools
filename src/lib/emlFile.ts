// .eml: the message as it travelled, headers and MIME parts and all. postal-mime
// does the parsing. Apple Mail's .emlx is the same thing with a byte count on
// the line before it and a property list after it.

import PostalMime, { type Address as RawAddress, type Email as Parsed } from "postal-mime";
import {
  emptyEmail,
  EmailError,
  isTnef,
  MAX_DEPTH,
  openEmail,
  safeName,
  type Address,
  type Attachment,
  type Email,
} from "./email";

const latin = (b: Uint8Array) => new TextDecoder("windows-1252").decode(b);

/** Header names a real message nearly always has at least one of. */
const TELLTALE =
  /^(?:from|to|cc|date|subject|received|return-path|message-id|mime-version|content-type|delivered-to|reply-to|x-[\w-]+):/im;

export async function readEml(input: Uint8Array, depth: number): Promise<Email> {
  let bytes = input;
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) bytes = bytes.subarray(3);

  let start = latin(bytes.subarray(0, 65536));
  const emlx = /^(\d+)[ \t]*\r?\n/.exec(start);
  if (emlx) {
    const from = emlx[0].length;
    bytes = bytes.subarray(from, from + Number(emlx[1]));
    start = latin(bytes.subarray(0, 65536));
  }
  // Blank lines before the headers would end them before they begin.
  const blank = /^(?:[ \t]*\r?\n)+/.exec(start)?.[0].length ?? 0;
  bytes = bytes.subarray(blank);
  start = start.slice(blank);

  if (/^From \S/.test(start) && /\r?\n\r?\nFrom \S+.*\d{4}\r?\n[\w-]+:/.test(latin(bytes)))
    throw new EmailError(
      "MAILBOX",
      "This file is a mailbox (MBOX) with many emails in it. This tool opens one email at a time, so save the one you need as an .eml file.",
    );
  const head = start.split(/\r?\n\r?\n/, 1)[0];
  if (!TELLTALE.test(head))
    throw new EmailError(
      "NOT_AN_EMAIL",
      "There are no email headers in this file, such as From or Subject. It may be another kind of file with the wrong ending on its name.",
    );

  let parsed: Parsed;
  try {
    // Attached emails stay whole, so they can be opened and saved on their own.
    parsed = await PostalMime.parse(bytes, { forceRfc822Attachments: true });
  } catch (e) {
    throw new EmailError(
      "DAMAGED_EML",
      `This email is damaged or built in a way that can't be read (${(e as Error).message}).`,
    );
  }

  const email = emptyEmail();
  email.subject = parsed.subject ?? "";
  email.from = addresses(parsed.from ? [parsed.from] : parsed.sender ? [parsed.sender] : []);
  email.to = addresses(parsed.to);
  email.cc = addresses(parsed.cc);
  email.bcc = addresses(parsed.bcc);
  email.date = parsed.date ?? "";
  email.html = parsed.html ?? "";
  email.text = parsed.text ?? "";
  email.headers = parsed.headerLines.map((h) => h.line).join("\n");

  let n = 0;
  for (const a of parsed.attachments) {
    n++;
    const bytes =
      typeof a.content === "string"
        ? new TextEncoder().encode(a.content)
        : new Uint8Array(a.content as ArrayBuffer);
    const type = a.mimeType || "application/octet-stream";

    if (/^application\/(?:x-)?pkcs7-mime$/i.test(type)) {
      const signed = /smime-type="?signed-data/i.test(head);
      email.notes.push(
        signed
          ? "This email is wrapped in a digital signature that this tool can't unwrap, so its text can't be shown. Open it in Outlook, Apple Mail or Thunderbird."
          : "This email is encrypted. Only a mail program that has the recipient's certificate can open it.",
      );
    }
    if (/^application\/pgp-encrypted$/i.test(type))
      email.notes.push(
        "This email is encrypted with PGP. Only a mail program that has the recipient's key can open it.",
      );

    // Outlook's wrapper, inside an ordinary email: unpack it on the spot.
    if (isTnef(bytes) && depth < MAX_DEPTH) {
      try {
        const { email: inner } = await openEmail(bytes, depth + 1);
        email.attachments.push(...inner.attachments);
        if (!email.html) email.html = inner.html;
        if (!email.html && !email.text.trim()) email.text = inner.text;
        email.notes.push(
          ...inner.notes,
          "This email had a winmail.dat file attached. It has been unpacked, and anything inside is listed with the attachments.",
        );
        continue;
      } catch {
        // Keep it as an ordinary attachment.
      }
    }

    const att: Attachment = {
      name: safeName(a.filename ?? "", ""),
      type,
      bytes,
      cid: a.contentId?.replace(/^<|>$/g, "") || undefined,
    };
    if (/^message\/rfc822$/i.test(type) || /\.(?:eml|msg)$/i.test(att.name)) {
      if (depth < MAX_DEPTH) {
        try {
          att.message = (await openEmail(bytes, depth + 1)).email;
        } catch {
          // It can still be saved.
        }
      }
      att.name ||= safeName(att.message?.subject ?? "", `attached email ${n}`) + ".eml";
    }
    att.name ||= `attachment ${n}${extensionFor(type)}`;
    email.attachments.push(att);
  }
  return email;
}

function addresses(list: RawAddress[] | undefined): Address[] {
  return (list ?? []).flatMap((a) =>
    a.group
      ? a.group.map((m) => ({ name: m.name ?? "", email: m.address ?? "" }))
      : [{ name: a.name ?? "", email: a.address ?? "" }],
  ).filter((a) => a.name || a.email);
}

const EXTENSIONS: Record<string, string> = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/svg+xml": ".svg",
  "application/pdf": ".pdf",
  "text/plain": ".txt",
  "text/html": ".html",
  "text/calendar": ".ics",
  "text/vcard": ".vcf",
  "application/pkcs7-mime": ".p7m",
  "application/pkcs7-signature": ".p7s",
};
export const extensionFor = (type: string) => EXTENSIONS[type.toLowerCase()] ?? "";
