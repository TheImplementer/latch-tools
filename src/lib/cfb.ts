// Compound File Binary: the little file system inside an Outlook .msg (and old
// .doc and .xls files). Layout from Microsoft's [MS-CFB].

import { EmailError } from "./email";

export interface Folder {
  folders: Map<string, Folder>;
  files: Map<string, Uint8Array>;
}

const END = 0xfffffffa; // this and above are markers, not sector numbers
const NONE = 0xffffffff;

const damaged = () =>
  new EmailError(
    "DAMAGED_MSG",
    "This Outlook file is damaged or incomplete. Try getting it again from wherever it came from.",
  );

export function readCompound(bytes: Uint8Array): Folder {
  if (bytes.length < 1536) throw damaged();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (at: number) => view.getUint16(at, true);
  const u32 = (at: number) => view.getUint32(at, true);

  const shift = u16(30);
  if (shift !== 9 && shift !== 12) throw damaged();
  const size = 1 << shift;
  const miniSize = 1 << u16(32);
  if (miniSize !== 64) throw damaged();
  const cutoff = u32(56);
  const sectors = Math.ceil(bytes.length / size) - 1;

  /** A sector, padded with zeros if the file stops partway through it. */
  const sector = (n: number): Uint8Array => {
    if (n >= sectors) throw damaged();
    const from = (n + 1) * size;
    const part = bytes.subarray(from, from + size);
    if (part.length === size) return part;
    const whole = new Uint8Array(size);
    whole.set(part);
    return whole;
  };
  const words = (b: Uint8Array) => {
    const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
    return Array.from({ length: b.length >> 2 }, (_, i) => v.getUint32(i * 4, true));
  };

  // Where the allocation table's own sectors are: 109 in the header, the rest
  // in a chain of their own.
  const fatAt: number[] = [];
  for (let i = 0; i < 109; i++) fatAt.push(u32(76 + i * 4));
  let next = u32(68);
  for (let guard = 0; next < END && guard <= sectors; guard++) {
    const list = words(sector(next));
    next = list.pop()!;
    fatAt.push(...list);
  }
  const fat: number[] = [];
  for (const n of fatAt) if (n < END) for (const w of words(sector(n))) fat.push(w);

  const chain = (start: number, table: number[], limit: number): number[] => {
    const out: number[] = [];
    for (let n = start; n < END; n = table[n] ?? NONE) {
      if (out.length > limit) throw damaged(); // a loop
      out.push(n);
    }
    return out;
  };
  const join = (parts: Uint8Array[], length: number) => {
    const out = new Uint8Array(length);
    let at = 0;
    for (const p of parts) {
      if (at >= length) break;
      out.set(p.subarray(0, length - at), at);
      at += p.length;
    }
    if (at < length) throw damaged();
    return out;
  };
  const whole = (start: number) => {
    const list = chain(start, fat, sectors);
    return join(list.map(sector), list.length * size);
  };

  const dir = whole(u32(48));
  const dirView = new DataView(dir.buffer);
  const entries = dir.length >> 7;
  if (!entries) throw damaged();
  const entry = (n: number) => {
    const at = n * 128;
    const nameLength = Math.max(0, Math.min(64, dirView.getUint16(at + 64, true)) - 2);
    return {
      name: new TextDecoder("utf-16le").decode(dir.subarray(at, at + nameLength)),
      type: dir[at + 66],
      left: dirView.getUint32(at + 68, true),
      right: dirView.getUint32(at + 72, true),
      child: dirView.getUint32(at + 76, true),
      start: dirView.getUint32(at + 116, true),
      size: dirView.getUint32(at + 120, true),
    };
  };

  const root = entry(0);
  const miniFat = words(whole(u32(60)));
  const mini = root.start < END ? whole(root.start) : new Uint8Array();
  const stream = (start: number, length: number): Uint8Array => {
    if (!length) return new Uint8Array();
    if (length > bytes.length) throw damaged();
    if (length >= cutoff) return join(chain(start, fat, sectors).map(sector), length);
    return join(
      chain(start, miniFat, miniFat.length).map((n) => mini.subarray(n * 64, n * 64 + 64)),
      length,
    );
  };

  // The names in a folder hang off its first child as a sorted tree.
  const seen = new Set<number>();
  const open = (child: number): Folder => {
    const folder: Folder = { folders: new Map(), files: new Map() };
    const todo = [child];
    while (todo.length) {
      const n = todo.pop()!;
      if (n >= entries) continue;
      if (seen.has(n)) throw damaged();
      seen.add(n);
      const e = entry(n);
      todo.push(e.left, e.right);
      if (e.type === 1) folder.folders.set(e.name, open(e.child));
      else if (e.type === 2) folder.files.set(e.name, stream(e.start, e.size));
    }
    return folder;
  };
  return open(root.child);
}
