// winmail.dat: what Outlook sends when it uses Rich Text to someone who doesn't
// have Outlook. The format is TNEF, from Microsoft's [MS-OXTNEF].

import { EmailError, MAX_DEPTH, openEmail, type Attachment, type Email } from "./email";
import { attachmentFrom, emailFrom, Props, T } from "./mapi";

const ATT = {
  FROM: 0x8000,
  SUBJECT: 0x8004,
  DATE_SENT: 0x8005,
  BODY: 0x800c,
  ATTACH_DATA: 0x800f,
  ATTACH_TITLE: 0x8010,
  ATTACH_RENDER: 0x9002,
  PROPS: 0x9003,
  RECIPIENTS: 0x9004,
  ATTACH_PROPS: 0x9005,
  CODEPAGE: 0x9007,
};

interface Part {
  props: Props;
  name?: string;
  bytes?: Uint8Array;
}

export async function readTnef(bytes: Uint8Array, depth: number): Promise<Email> {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let props = new Props();
  let recipients: Props[] = [];
  const parts: Part[] = [];
  let page: number | undefined;
  let subject: Uint8Array | undefined;
  let body: Uint8Array | undefined;
  let damaged = false;

  let at = 6; // past the signature and a key nobody uses
  while (at + 9 <= bytes.length) {
    const level = bytes[at];
    const id = v.getUint16(at + 1, true);
    const length = v.getUint32(at + 5, true);
    const from = at + 9;
    const to = from + length;
    if ((level !== 1 && level !== 2) || to + 2 > bytes.length) {
      damaged = true;
      break;
    }
    const data = bytes.subarray(from, to);
    let sum = 0;
    for (const b of data) sum = (sum + b) & 0xffff;
    if (sum !== v.getUint16(to, true)) damaged = true;
    at = to + 2;

    if (id === ATT.ATTACH_RENDER) {
      parts.push({ props: new Props() });
      continue;
    }
    const part = parts.at(-1);
    try {
      if (id === ATT.CODEPAGE && data.length >= 4) page = v.getUint32(from, true);
      else if (id === ATT.SUBJECT) subject = data;
      else if (id === ATT.BODY) body = data;
      else if (id === ATT.PROPS) props = new Reader(data).props(page);
      else if (id === ATT.RECIPIENTS) recipients = new Reader(data).rows(page);
      else if (id === ATT.ATTACH_TITLE && part)
        part.name = new Props8(data, page).text;
      else if (id === ATT.ATTACH_DATA && part) part.bytes = data;
      else if (id === ATT.ATTACH_PROPS && part) part.props = new Reader(data).props(page);
    } catch {
      damaged = true;
    }
  }

  props.page ??= page;
  if (subject && !props.has(0x0037)) props.set(0x0037, T.STRING8, subject);
  if (body && !props.has(0x1000)) props.set(0x1000, T.STRING8, body);

  const attachments: Attachment[] = [];
  for (const [i, part] of parts.entries()) {
    // An attached email is a TNEF of its own, after a 16-byte label.
    const object = part.props.int(0x3705) === 5 ? part.props.bytes(0x3701) : undefined;
    let inner: Email | undefined;
    if (object && depth < MAX_DEPTH) {
      try {
        inner = (await openEmail(object.subarray(16), depth + 1)).email;
      } catch {
        // Listed below as one that couldn't be read.
      }
    }
    if (object && !inner) {
      attachments.push({
        name: part.name || `attached email ${i + 1}`,
        type: "application/octet-stream",
        problem: "This attached email couldn't be read.",
      });
      continue;
    }
    const a = attachmentFrom(part.props, i + 1, inner, part);
    if (a.bytes && /\.(?:eml|msg)$/i.test(a.name) && depth < MAX_DEPTH) {
      try {
        a.message = (await openEmail(a.bytes, depth + 1)).email;
      } catch {
        // It can still be saved.
      }
    }
    attachments.push(a);
  }

  const email = emailFrom(props, recipients, attachments);
  if (damaged) {
    if (!attachments.length && !email.html && !email.text.trim() && !email.subject)
      throw new EmailError(
        "DAMAGED_WINMAIL",
        "This winmail.dat is damaged or incomplete, and nothing in it could be read. Try downloading it from the email again.",
      );
    email.notes.push(
      "This winmail.dat is damaged. What could be read is here, but something may be missing or broken.",
    );
  }
  return email;
}

/** One 8-bit string outside any property list. */
class Props8 {
  text: string;
  constructor(bytes: Uint8Array, page: number | undefined) {
    const p = new Props();
    p.set(1, T.STRING8, bytes);
    this.text = p.text(1, page);
  }
}

/** Reads the property lists. Everything in them is padded to four bytes. */
class Reader {
  private at = 0;
  private v: DataView;
  constructor(private b: Uint8Array) {
    this.v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  }
  private u32() {
    const n = this.v.getUint32(this.at, true);
    this.at += 4;
    return n;
  }
  private take(length: number) {
    if (this.at + length > this.b.length) throw new RangeError("past the end");
    const part = this.b.subarray(this.at, this.at + length);
    this.at += (length + 3) & ~3;
    return part;
  }

  rows(page: number | undefined): Props[] {
    const n = this.u32();
    const out: Props[] = [];
    for (let i = 0; i < n; i++) out.push(this.props(page));
    return out;
  }

  props(page: number | undefined): Props {
    const props = new Props();
    props.page = page;
    const n = this.u32();
    for (let i = 0; i < n; i++) {
      const tag = this.u32();
      const type = tag & 0xffff;
      const id = tag >>> 16;
      if (id >= 0x8000) {
        this.take(16); // which family of named properties
        if (this.u32() === 0) this.u32();
        else this.take(this.u32());
      }
      const many = (type & 0x1000) !== 0;
      const base = type & 0xefff;
      const fixed = FIXED_SIZE[base];
      if (fixed) {
        const count = many ? this.u32() : 1;
        for (let k = 0; k < count; k++) {
          const value = this.take(fixed);
          if (k === 0) props.set(id, base, value);
        }
      } else if (base === T.STRING8 || base === T.UNICODE || base === T.BINARY || base === T.OBJECT) {
        const count = this.u32();
        for (let k = 0; k < count; k++) {
          const value = this.take(this.u32());
          if (k === 0) props.set(id, base, value);
        }
      } else throw new RangeError(`unknown property type ${type}`);
    }
    return props;
  }
}

const FIXED_SIZE: Record<number, number> = {
  0x01: 4, 0x02: 4, 0x03: 4, 0x04: 4, 0x05: 8, 0x06: 8, 0x07: 8, 0x0a: 4, 0x0b: 4,
  0x14: 8, 0x40: 8, 0x48: 16,
};
