// What the email tools know about a message, whichever kind of file it came in.
// The readers are emlFile.ts (.eml), msgFile.ts (Outlook .msg) and tnef.ts
// (winmail.dat). They all run in email.worker.ts and touch no DOM.

export interface Address {
  name: string;
  /** Empty when the file only holds an internal Exchange address. */
  email: string;
}

export interface Attachment {
  name: string;
  type: string;
  /** Missing when the item can't be saved as a file; `problem` says why. */
  bytes?: Uint8Array;
  /** Matches a cid: link in the HTML. */
  cid?: string;
  /** An email attached to this one, already read. */
  message?: Email;
  problem?: string;
}

export interface Email {
  subject: string;
  from: Address[];
  to: Address[];
  cc: Address[];
  bcc: Address[];
  /** ISO 8601, or whatever the file says if that isn't a date. */
  date: string;
  html: string;
  text: string;
  attachments: Attachment[];
  /** Every header line, as sent. Empty when the file doesn't keep them. */
  headers: string;
  /** Plain sentences about anything that is missing or was changed. */
  notes: string[];
}

export type Kind = "eml" | "msg" | "winmail";

export class EmailError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** So that a lost connection isn't reported as a damaged file. */
const loading = <T>(reader: Promise<T>) =>
  reader.catch(() => {
    throw new EmailError("LOAD_FAILED", LOAD_FAILED);
  });
export const LOAD_FAILED =
  "Part of this tool didn't load. Check your connection, reload the page and try again.";

/** How many emails deep an attached email can be. */
export const MAX_DEPTH = 8;

export const emptyEmail = (): Email => ({
  subject: "",
  from: [],
  to: [],
  cc: [],
  bcc: [],
  date: "",
  html: "",
  text: "",
  attachments: [],
  headers: "",
  notes: [],
});

const starts = (b: Uint8Array, ...sig: number[]) => sig.every((v, i) => b[i] === v);
export const isMsg = (b: Uint8Array) =>
  starts(b, 0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1);
/** message.rpmsg, the locked part of an email protected in Outlook. */
const isRpmsg = (b: Uint8Array) =>
  starts(b, 0x76, 0xe8, 0x04, 0x60, 0xc4, 0x11, 0xe3, 0x86);
export const isTnef = (b: Uint8Array) => starts(b, 0x78, 0x9f, 0x3e, 0x22);

const LOOKALIKES: [string, number[]][] = [
  ["a PDF", [0x25, 0x50, 0x44, 0x46]],
  ["a ZIP file or an Office document", [0x50, 0x4b, 3, 4]],
  ["an Outlook data file (PST or OST), which holds a whole mailbox", [0x21, 0x42, 0x44, 0x4e]],
  ["a JPG picture", [0xff, 0xd8, 0xff]],
  ["a PNG picture", [0x89, 0x50, 0x4e, 0x47]],
  ["a GIF picture", [0x47, 0x49, 0x46, 0x38]],
];

/** Read an email file of any supported kind, going by what is in it. */
export async function openEmail(
  bytes: Uint8Array,
  depth = 0,
): Promise<{ kind: Kind; email: Email }> {
  if (!bytes.length) throw new EmailError("EMPTY_FILE", "This file is empty.");
  if (isRpmsg(bytes))
    throw new EmailError(
      "PROTECTED_EMAIL",
      "This is an RPMSG file, the encrypted part of a protected Outlook email. It can't be opened by itself. Go back to the email it came in, and open the message from there.",
    );
  if (isMsg(bytes)) {
    const { readMsg } = await loading(import("./msgFile"));
    return { kind: "msg", email: noteProtected(await readMsg(bytes, depth)) };
  }
  if (isTnef(bytes)) {
    const { readTnef } = await loading(import("./tnef"));
    return { kind: "winmail", email: await readTnef(bytes, depth) };
  }
  for (const [what, sig] of LOOKALIKES)
    if (starts(bytes, ...sig))
      throw new EmailError("NOT_AN_EMAIL", `This is ${what}, not an email.`);
  const { readEml } = await loading(import("./emlFile"));
  return { kind: "eml", email: noteProtected(await readEml(bytes, depth)) };
}

/** Otherwise the wrapper's stand-in text looks like the whole message. */
function noteProtected(email: Email): Email {
  if (email.attachments.some((a) => a.bytes && isRpmsg(a.bytes)))
    email.notes.unshift(
      "This is a protected email. The real message is encrypted inside the attached RPMSG file, and only the people it was sent to can open it, in Outlook or through the link in the email.",
    );
  return email;
}

/**
 * A name that is safe to save under. Control characters go, and so do the
 * invisible ones that reverse text, which can make "gpj.exe" read as "exe.jpg".
 */
export function safeName(name: string, fallback: string): string {
  const clean = name
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "")
    .replace(/[\\/:*?"<>|]/g, "_")
    .replace(/^[\s.]+|[\s.]+$/g, "");
  if (clean.length <= 150) return clean || fallback;
  const ext = /\.[^.]{1,10}$/.exec(clean)?.[0] ?? "";
  return clean.slice(0, 150 - ext.length) + ext;
}
