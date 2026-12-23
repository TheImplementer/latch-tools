// Writes a ZIP one file at a time, handing finished pieces to Blobs as it goes
// so that a large archive doesn't have to fit in the page's memory. JSZip, used
// elsewhere here, holds everything at once.
//
// Plain ZIP only, without the ZIP64 extension. That caps it at 65,535 entries
// and 4 GB, and MAX_ENTRIES and MAX_BYTES below keep callers inside that.

export const MAX_ENTRIES = 65_000;
export const MAX_BYTES = 4_000_000_000;

const TABLES = (() => {
  const t = Array.from({ length: 8 }, () => new Uint32Array(256));
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[0][n] = c >>> 0;
  }
  for (let n = 0; n < 256; n++)
    for (let k = 1; k < 8; k++) t[k][n] = (t[0][t[k - 1][n] & 255] ^ (t[k - 1][n] >>> 8)) >>> 0;
  return t;
})();

/** Running CRC-32. Start with 0 and pass each result back in. */
export function crc32(crc: number, b: Uint8Array): number {
  const [t0, t1, t2, t3, t4, t5, t6, t7] = TABLES;
  let c = ~crc;
  let i = 0;
  for (const end = b.length - 7; i < end; i += 8) {
    c ^= b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24);
    c =
      t7[c & 255] ^ t6[(c >>> 8) & 255] ^ t5[(c >>> 16) & 255] ^ t4[c >>> 24] ^
      t3[b[i + 4]] ^ t2[b[i + 5]] ^ t1[b[i + 6]] ^ t0[b[i + 7]];
  }
  for (; i < b.length; i++) c = t0[(c ^ b[i]) & 255] ^ (c >>> 8);
  return ~c >>> 0;
}

export interface ZipItem {
  /** Path inside the ZIP, with forward slashes and no trailing one. */
  name: string;
  directory?: boolean;
  dosTime: number;
  /** Unix permissions, or 0. */
  mode?: number;
  crc: number;
  data: Blob;
}

/** Already compressed, so squeezing them again costs time and saves nothing. */
const PACKED =
  /\.(?:jpe?g|jfif|png|gif|webp|avif|heic|jxl|mp[34]|m4[av]|mkv|webm|mov|avi|wmv|flv|aac|ogg|opus|flac|zip|rar|7z|gz|bz2|xz|zst|cb[rz]|docx|xlsx|pptx|epub|jar|apk|dmg|iso\.gz|woff2?)$/i;

/** Compressed, or undefined where the browser can't or it wouldn't help. */
async function deflate(name: string, data: Blob): Promise<Blob | undefined> {
  if (data.size < 32 || PACKED.test(name)) return;
  let stream: CompressionStream;
  try {
    stream = new CompressionStream("deflate-raw");
  } catch {
    return;
  }
  const out = await new Response(data.stream().pipeThrough(stream)).blob();
  return out.size < data.size ? out : undefined;
}

export class ZipWriter {
  private readonly pieces: BlobPart[] = [];
  private readonly directory: Uint8Array<ArrayBuffer>[] = [];
  private at = 0;

  get size() {
    return this.at;
  }
  get count() {
    return this.directory.length;
  }

  async add(item: ZipItem): Promise<void> {
    const packed = item.directory ? undefined : await deflate(item.name, item.data);
    const data = packed ?? item.data;
    const name = new TextEncoder().encode(item.directory ? `${item.name}/` : item.name);
    const fields = new DataView(new ArrayBuffer(26));
    fields.setUint16(0, 20, true); // version needed
    fields.setUint16(2, 0x0800, true); // names are UTF-8
    fields.setUint16(4, packed ? 8 : 0, true);
    fields.setUint32(6, item.dosTime, true);
    fields.setUint32(10, item.crc, true);
    fields.setUint32(14, data.size, true);
    fields.setUint32(18, item.data.size, true);
    fields.setUint16(22, name.length, true);
    const shared = new Uint8Array(fields.buffer);

    const local = new Uint8Array(30 + name.length);
    local.set([0x50, 0x4b, 3, 4]);
    local.set(shared, 4);
    local.set(name, 30);

    const central = new Uint8Array(46 + name.length);
    const v = new DataView(central.buffer);
    central.set([0x50, 0x4b, 1, 2]);
    v.setUint16(4, item.mode ? 0x0314 : 20, true); // made by: Unix or DOS
    central.set(shared, 6);
    const type = item.directory ? 0o040000 : 0o100000;
    v.setUint32(38, (((item.mode ? type | (item.mode & 0o777) : 0) << 16) | (item.directory ? 0x10 : 0)) >>> 0, true);
    v.setUint32(42, this.at, true);
    central.set(name, 46);

    this.pieces.push(local, data);
    this.directory.push(central);
    this.at += local.length + data.size;
  }

  finish(): Blob {
    const end = new Uint8Array(22);
    const v = new DataView(end.buffer);
    end.set([0x50, 0x4b, 5, 6]);
    v.setUint16(8, this.directory.length, true);
    v.setUint16(10, this.directory.length, true);
    v.setUint32(12, this.directory.reduce((n, d) => n + d.length, 0), true);
    v.setUint32(16, this.at, true);
    return new Blob([...this.pieces, ...this.directory, end], { type: "application/zip" });
  }
}
