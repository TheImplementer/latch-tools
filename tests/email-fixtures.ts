// Builds the email files the tests open. Writers for the three formats, kept
// apart from the readers in src/lib so a shared mistake can't hide: the .msg
// output was also checked against @kenjiuno/msgreader.

const te = new TextEncoder();
export const utf16 = (s: string) => {
  const b = new Uint8Array(s.length * 2);
  const v = new DataView(b.buffer);
  for (let i = 0; i < s.length; i++) v.setUint16(i * 2, s.charCodeAt(i), true);
  return b;
};
export const ascii = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));
export const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};
const num = (size: 1 | 2 | 4, ...values: number[]) => {
  const b = new Uint8Array(size * values.length);
  const v = new DataView(b.buffer);
  values.forEach((n, i) => {
    if (size === 1) b[i] = n;
    else if (size === 2) v.setUint16(i * 2, n, true);
    else v.setUint32(i * 4, n >>> 0, true);
  });
  return b;
};
export const base64 = (b: Uint8Array) => Buffer.from(b).toString("base64");

/** 12 x 12, solid green. */
export const PNG = new Uint8Array(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAwAAAAMCAIAAADZF8uwAAAAFElEQVR42mNgWMJAGI0qGlU0hBUBAMcFl5E7VgN4AAAAAElFTkSuQmCC",
    "base64",
  ),
);

// ---- .eml -----------------------------------------------------------------

export interface EmlOptions {
  html?: string;
  text?: string;
  headers?: string[];
  attachments?: { name: string; type: string; bytes: Uint8Array; cid?: string }[];
}

export function makeEml(o: EmlOptions): Uint8Array {
  const headers = o.headers ?? [
    "From: =?utf-8?Q?Zo=C3=AB_Marchetti?= <zoe@example.com>",
    "To: Tom Okafor <tom@example.org>, team@example.net",
    "Cc: Priya Raman <priya@example.com>",
    "Subject: =?utf-8?B?UXVvdGUg4oCUIMKjNDIwIPCfmIA=?=", // Quote — £420 😀
    "Date: Tue, 22 Dec 2026 10:02:00 +0000",
    "Message-ID: <1@example.com>",
  ];
  const part = (type: string, body: string) =>
    [`Content-Type: ${type}; charset=utf-8`, "Content-Transfer-Encoding: base64", "", wrap(base64(te.encode(body)))].join("\r\n");
  const bodies: string[] = [];
  if (o.text !== undefined) bodies.push(part("text/plain", o.text));
  if (o.html !== undefined) bodies.push(part("text/html", o.html));
  const lines = [
    ...headers,
    "MIME-Version: 1.0",
    'Content-Type: multipart/mixed; boundary="outer"',
    "",
    "--outer",
    'Content-Type: multipart/alternative; boundary="inner"',
    "",
    ...bodies.flatMap((b) => ["--inner", b]),
    "--inner--",
    ...(o.attachments ?? []).flatMap((a) => [
      "--outer",
      `Content-Type: ${a.type}; name="${a.name}"`,
      "Content-Transfer-Encoding: base64",
      `Content-Disposition: ${a.cid ? "inline" : "attachment"}; filename="${a.name}"`,
      ...(a.cid ? [`Content-ID: <${a.cid}>`] : []),
      "",
      wrap(base64(a.bytes)),
    ]),
    "--outer--",
    "",
  ];
  return te.encode(lines.join("\r\n"));
}
const wrap = (s: string) => s.replace(/.{76}/g, "$&\r\n");

// ---- Compound file ----------------------------------------------------------

export type Tree = { [name: string]: Uint8Array | Tree };

/** A version 3 compound file: 512-byte sectors, small streams in the mini stream. */
export function makeCompound(tree: Tree): Uint8Array {
  interface Entry { name: string; type: number; right: number; child: number; start: number; size: number }
  const NONE = 0xffffffff;
  const END = 0xfffffffe;
  const entries: Entry[] = [{ name: "Root Entry", type: 5, right: NONE, child: NONE, start: END, size: 0 }];
  const sectors: Uint8Array[] = [];
  const fat: number[] = [];
  const mini: Uint8Array[] = [];
  const miniFat: number[] = [];

  const store = (b: Uint8Array): number => {
    if (!b.length) return END;
    const first = sectors.length;
    for (let i = 0; i < b.length; i += 512) {
      const s = new Uint8Array(512);
      s.set(b.subarray(i, i + 512));
      sectors.push(s);
      fat.push(i + 512 < b.length ? sectors.length : END);
    }
    return first;
  };
  const storeMini = (b: Uint8Array): number => {
    if (!b.length) return END;
    const first = mini.length;
    for (let i = 0; i < b.length; i += 64) {
      const s = new Uint8Array(64);
      s.set(b.subarray(i, i + 64));
      mini.push(s);
      miniFat.push(i + 64 < b.length ? mini.length : END);
    }
    return first;
  };
  const add = (t: Tree): number => {
    // Siblings as a plain chain to the right, in the order Windows sorts them.
    const names = Object.keys(t).sort((a, b) => a.length - b.length || (a.toUpperCase() < b.toUpperCase() ? -1 : 1));
    const at = names.map((name) => entries.push({ name, type: 2, right: NONE, child: NONE, start: END, size: 0 }) - 1);
    names.forEach((name, i) => {
      const e = entries[at[i]];
      e.right = at[i + 1] ?? NONE;
      const v = t[name];
      if (v instanceof Uint8Array) {
        e.size = v.length;
        e.start = v.length >= 4096 ? store(v) : storeMini(v);
      } else {
        e.type = 1;
        e.start = 0;
        e.child = add(v);
      }
    });
    return at[0] ?? NONE;
  };
  entries[0].child = add(tree);
  const miniStream = concat(...mini);
  entries[0].size = miniStream.length;
  entries[0].start = store(miniStream);
  const miniFatAt = store(num(4, ...miniFat, ...Array((128 - (miniFat.length % 128)) % 128).fill(NONE)));
  while (entries.length % 4) entries.push({ name: "", type: 0, right: NONE, child: NONE, start: 0, size: 0 });
  const dir = concat(
    ...entries.map((e) => {
      const b = new Uint8Array(128);
      b.set(utf16(e.name));
      const v = new DataView(b.buffer);
      v.setUint16(64, e.name ? (e.name.length + 1) * 2 : 0, true);
      b[66] = e.type;
      b[67] = 1;
      v.setUint32(68, NONE, true);
      v.setUint32(72, e.right, true);
      v.setUint32(76, e.child, true);
      v.setUint32(116, e.start, true);
      v.setUint32(120, e.size, true);
      return b;
    }),
  );
  const dirAt = store(dir);

  let fatCount = 1;
  while (fatCount * 128 < sectors.length + fatCount) fatCount++;
  if (fatCount > 109) throw new Error("too big for this writer");
  const fatAt = Array.from({ length: fatCount }, (_, i) => sectors.length + i);
  const table = [...fat, ...fatAt.map(() => 0xfffffffd)];
  while (table.length % 128) table.push(NONE);

  const header = new Uint8Array(512);
  header.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
  const h = new DataView(header.buffer);
  h.setUint16(24, 0x3e, true);
  h.setUint16(26, 3, true);
  h.setUint16(28, 0xfffe, true);
  h.setUint16(30, 9, true);
  h.setUint16(32, 6, true);
  h.setUint32(44, fatCount, true);
  h.setUint32(48, dirAt, true);
  h.setUint32(56, 4096, true);
  h.setUint32(60, miniFatAt, true);
  h.setUint32(64, Math.ceil(miniFat.length / 128), true);
  h.setUint32(68, END, true);
  for (let i = 0; i < 109; i++) h.setUint32(76 + i * 4, fatAt[i] ?? NONE, true);
  return concat(header, ...sectors, num(4, ...table));
}

// ---- Outlook properties -----------------------------------------------------

/** [id, type, value]: 0x1f Unicode, 0x1e 8-bit bytes, 0x102 binary, 0x03 number, 0x40 date. */
export type Prop = [number, number, string | Uint8Array | number | Date];

const filetime = (d: Date) => {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, (BigInt(d.getTime()) + 11644473600000n) * 10000n, true);
  return b;
};
const raw = ([, type, v]: Prop): Uint8Array => {
  if (typeof v === "string") return type === 0x1f ? utf16(v) : ascii(v);
  if (typeof v === "number") return num(4, v);
  return v instanceof Date ? filetime(v) : v;
};

// ---- .msg -------------------------------------------------------------------

export interface MsgSpec {
  props: Prop[];
  recipients?: Prop[][];
  attachments?: (Prop[] | { props: Prop[]; message: MsgSpec })[];
}

export const makeMsg = (m: MsgSpec): Uint8Array => makeCompound(msgTree(m, 32));

function msgTree(m: MsgSpec, header: number): Tree {
  const tree = propTree(m.props, header);
  const hex = (i: number) => i.toString(16).toUpperCase().padStart(8, "0");
  m.recipients?.forEach((r, i) => (tree[`__recip_version1.0_#${hex(i)}`] = propTree(r, 8)));
  m.attachments?.forEach((a, i) => {
    const folder = propTree(Array.isArray(a) ? a : a.props, 8);
    if (!Array.isArray(a)) folder["__substg1.0_3701000D"] = msgTree(a.message, 24);
    tree[`__attach_version1.0_#${hex(i)}`] = folder;
  });
  if (header === 32)
    tree["__nameid_version1.0"] = {
      "__substg1.0_00020102": new Uint8Array(),
      "__substg1.0_00030102": new Uint8Array(),
      "__substg1.0_00040102": new Uint8Array(),
    };
  return tree;
}

function propTree(props: Prop[], header: number): Tree {
  const tree: Tree = {};
  const rows: Uint8Array[] = [new Uint8Array(header)];
  for (const p of props) {
    const [id, type] = p;
    const value = raw(p);
    const row = new Uint8Array(16);
    row.set(num(2, type, id));
    row.set(num(4, 6), 4);
    if (type === 0x1f || type === 0x1e || type === 0x102) {
      const end = type === 0x1f ? 2 : type === 0x1e ? 1 : 0;
      row.set(num(4, value.length + end), 8);
      const tag = (id.toString(16).padStart(4, "0") + type.toString(16).padStart(4, "0")).toUpperCase();
      tree[`__substg1.0_${tag}`] = value;
    } else row.set(value, 8);
    rows.push(row);
  }
  tree["__properties_version1.0"] = concat(...rows);
  return tree;
}

// ---- winmail.dat -------------------------------------------------------------

export interface TnefSpec {
  codepage?: number;
  props: Prop[];
  recipients?: Prop[][];
  attachments?: { title?: string; data?: Uint8Array; props?: Prop[] }[];
}

export function makeTnef(t: TnefSpec): Uint8Array {
  const attr = (level: number, id: number, data: Uint8Array) => {
    let sum = 0;
    for (const b of data) sum = (sum + b) & 0xffff;
    return concat(num(1, level), num(4, id, data.length), data, num(2, sum));
  };
  const pad = (b: Uint8Array) => concat(b, new Uint8Array((4 - (b.length % 4)) % 4));
  const list = (props: Prop[]) =>
    concat(
      num(4, props.length),
      ...props.map((p) => {
        const [id, type] = p;
        let v = raw(p);
        const head = [num(2, type, id)];
        // A named property, to prove its name is stepped over.
        if (id >= 0x8000) head.push(new Uint8Array(16), num(4, 1, 6), pad(utf16("abc")));
        if (type === 0x1f) v = concat(v, new Uint8Array(2));
        if (type === 0x1e) v = concat(v, new Uint8Array(1));
        if (type === 0x1f || type === 0x1e || type === 0x102 || type === 0x0d)
          head.push(num(4, 1, v.length));
        return concat(...head, pad(v));
      }),
    );
  return concat(
    num(4, 0x223e9f78),
    num(2, 1),
    attr(1, 0x89006, num(4, 0x10000)),
    attr(1, 0x69007, num(4, t.codepage ?? 1252, 0)),
    ...(t.recipients ? [attr(1, 0x69004, concat(num(4, t.recipients.length), ...t.recipients.map(list)))] : []),
    attr(1, 0x69003, list(t.props)),
    ...(t.attachments ?? []).flatMap((a) => [
      attr(2, 0x69002, new Uint8Array(14)),
      ...(a.title ? [attr(2, 0x18010, ascii(a.title + "\0"))] : []),
      ...(a.data ? [attr(2, 0x6800f, a.data)] : []),
      ...(a.props ? [attr(2, 0x69005, list(a.props))] : []),
    ]),
  );
}

/** Compressed RTF the way Outlook stores it, using back references where it can. */
export function packRtf(rtf: string): Uint8Array {
  const primer =
    "{\\rtf1\\ansi\\mac\\deff0\\deftab720{\\fonttbl;}{\\f0\\fnil \\froman \\fswiss \\fmodern \\fscript \\fdecor MS Sans SerifSymbolArialTimes New RomanCourier{\\colortbl\\red0\\green0\\blue0\r\n\\par \\pard\\plain\\f0\\fs20\\b\\i\\u\\tab\\tx";
  const src = primer + rtf;
  const items: number[][] = [];
  let at = primer.length;
  while (at < src.length) {
    let best = 0;
    let from = 0;
    const low = Math.max(0, at - 4000);
    for (let len = Math.min(17, src.length - at); len >= 2; len--) {
      const hit = src.lastIndexOf(src.slice(at, at + len), at - len);
      if (hit >= low) {
        best = len;
        from = hit;
        break;
      }
    }
    if (best) {
      const token = ((from & 4095) << 4) | (best - 2);
      items.push([token >> 8, token & 255]);
      at += best;
    } else items.push([src.charCodeAt(at++)]);
  }
  const end = ((at & 4095) << 4) | 0;
  items.push([end >> 8, end & 255]);
  const body: number[] = [];
  for (let i = 0; i < items.length; i += 8) {
    const run = items.slice(i, i + 8);
    body.push(run.reduce((f, it, k) => f | (it.length === 2 ? 1 << k : 0), 0), ...run.flat());
  }
  return concat(num(4, body.length + 12, rtf.length, 0x75465a4c, 0), Uint8Array.from(body));
}

/** Roughly what Outlook writes when it folds HTML into RTF. */
export const FOLDED =
  "{\\rtf1\\ansi\\ansicpg1252\\fromhtml1 \\deff0{\\fonttbl\r\n{\\f0\\fswiss Arial;}\r\n{\\f1\\fmodern\\fcharset204 Courier New;}}\r\n" +
  "{\\colortbl\\red0\\green0\\blue0;}\r\n\\uc1\\pard\\plain\\deftab360 \\f0\\fs24\r\n" +
  "{\\*\\htmltag19 <html>}{\\*\\htmltag34 <head>}{\\*\\htmltag1 <style>p \\{ color: #c00 \\}</style>}{\\*\\htmltag41 </head>}{\\*\\htmltag50 <body>}" +
  "\\htmlrtf {\\htmlrtf0{\\*\\htmltag64 <p class=\"a\">}\\htmlrtf {\\b\\htmlrtf0 Caf\\'e9 costs \\u8364?5 \\{net\\}\\htmlrtf \\par}\\htmlrtf0{\\*\\htmltag72 </p>}\r\n" +
  "{\\*\\htmltag64 <p>}\\f1 \\'cf\\'f0\\'e8\\'e2\\'e5\\'f2\\f0 {\\*\\mhtmltag84 <a href=\"x\">}{\\*\\htmltag84 <a href=\"https://example.com/\">}link{\\*\\htmltag92 </a>}{\\*\\htmltag72 </p>}" +
  "\\htmlrtf }\\htmlrtf0{\\*\\htmltag58 </body>}{\\*\\htmltag27 </html>}}";
