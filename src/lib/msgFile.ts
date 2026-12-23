// Outlook .msg files: a compound file with one stream for each property.
// Layout from Microsoft's [MS-OXMSG].

import { readCompound, type Folder } from "./cfb";
import { EmailError, MAX_DEPTH, openEmail, type Attachment, type Email } from "./email";
import { attachmentFrom, emailFrom, Props, stringPage, T } from "./mapi";

const FIXED = "__properties_version1.0";
/** Bytes before the first entry, which depend on what the properties are of. */
const HEADER = { top: 32, inner: 24, part: 8 };

export async function readMsg(bytes: Uint8Array, depth: number): Promise<Email> {
  const root = readCompound(bytes);
  if (!root.files.has(FIXED))
    throw new EmailError(
      "NOT_AN_EMAIL",
      "This isn't an Outlook email. It is an older Office document or another file of the same family, such as a .doc or .xls.",
    );
  return message(root, HEADER.top, depth);
}

async function message(folder: Folder, header: number, depth: number): Promise<Email> {
  const props = readProps(folder, header);
  const page = stringPage(props);
  props.page = page;

  const named = (prefix: string) =>
    [...folder.folders].filter(([n]) => n.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1));
  const recipients = named("__recip_version1.0_").map(([, f]) => readProps(f, HEADER.part));

  const attachments: Attachment[] = [];
  for (const [i, [, f]] of named("__attach_version1.0_").entries()) {
    const p = readProps(f, HEADER.part);
    p.page = page;
    const inside = f.folders.get("__substg1.0_3701000D");
    let inner: Email | undefined;
    if (inside?.files.has(FIXED) && depth < MAX_DEPTH)
      inner = await message(inside, HEADER.inner, depth + 1);
    const a = attachmentFrom(p, i + 1, inner);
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

  // A signed email is kept as Outlook received it, in one attachment.
  if (/^IPM\.Note\.SMIME\.MultipartSigned$/i.test(props.text(0x001a)) && attachments.length === 1) {
    const [whole] = attachments;
    if (whole.bytes && depth < MAX_DEPTH) {
      try {
        const { email: signed } = await openEmail(whole.bytes, depth + 1);
        email.html = signed.html;
        email.text = signed.text;
        email.attachments = signed.attachments;
        email.notes.push(...signed.notes);
      } catch {
        // Leave it as the attachment it is.
      }
    }
  }
  return email;
}

function readProps(folder: Folder, header: number): Props {
  const props = new Props();
  const fixed = folder.files.get(FIXED);
  if (fixed) {
    const v = new DataView(fixed.buffer, fixed.byteOffset, fixed.byteLength);
    for (let at = header; at + 16 <= fixed.length; at += 16) {
      const type = v.getUint16(at, true);
      const id = v.getUint16(at + 2, true);
      if (type === T.INT16 || type === T.INT32 || type === T.BOOL || type === T.TIME)
        props.set(id, type, fixed.subarray(at + 8, at + 16));
    }
  }
  for (const [name, bytes] of folder.files) {
    const m = /^__substg1\.0_([0-9a-f]{4})([0-9a-f]{4})$/i.exec(name);
    if (m) props.set(parseInt(m[1], 16), parseInt(m[2], 16), bytes);
  }
  return props;
}
