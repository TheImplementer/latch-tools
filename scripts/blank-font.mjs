// Prints BLANK_FONT for src/lib/emailPdf.ts: the smallest TrueType font that PDF
// readers accept, with nothing in it but an empty glyph half an em wide. It is
// what the invisible, searchable text in a saved email is set in.
//
//   node scripts/blank-font.mjs

const u8 = (n) => new DataView(new ArrayBuffer(n));

const head = u8(54);
head.setUint32(0, 0x10000);
head.setUint32(4, 0x10000);
head.setUint32(12, 0x5f0f3cf5); // the magic number every head table has
head.setUint16(16, 3);
head.setUint16(18, 1000); // units per em
head.setInt16(38, -200);
head.setInt16(40, 500);
head.setInt16(42, 800);
head.setUint16(46, 8);
head.setInt16(48, 2);

const hhea = u8(36);
hhea.setUint32(0, 0x10000);
hhea.setInt16(4, 800); // ascent
hhea.setInt16(6, -200); // descent
hhea.setUint16(10, 500);
hhea.setInt16(18, 1);
hhea.setUint16(34, 1);

const maxp = u8(32);
maxp.setUint32(0, 0x10000);
maxp.setUint16(4, 2); // two glyphs: "missing" and the blank one
maxp.setUint16(14, 2);

const hmtx = u8(6);
hmtx.setUint16(0, 500); // both are this wide

const cmap = u8(44);
cmap.setUint16(2, 1);
cmap.setUint16(4, 3);
cmap.setUint16(6, 1);
cmap.setUint32(8, 12);
cmap.setUint16(12, 4);
cmap.setUint16(14, 24);
cmap.setUint16(18, 2);
cmap.setUint16(20, 2);
cmap.setUint16(26, 0xffff);
cmap.setUint16(30, 0xffff);
cmap.setUint16(32, 1);

const post = u8(32);
post.setUint32(0, 0x30000);
const name = u8(6);
name.setUint16(4, 6);

const tables = { cmap, glyf: u8(4), head, hhea, hmtx, loca: u8(6), maxp, name, post };
const names = Object.keys(tables).sort();
let offset = 12 + 16 * names.length;
const directory = u8(offset);
directory.setUint32(0, 0x10000);
directory.setUint16(4, names.length);
directory.setUint16(6, 128);
directory.setUint16(8, 3);
directory.setUint16(10, names.length * 16 - 128);
const parts = [];
names.forEach((tag, i) => {
  const bytes = new Uint8Array(tables[tag].buffer);
  const padded = new Uint8Array((bytes.length + 3) & ~3);
  padded.set(bytes);
  const view = new DataView(padded.buffer);
  let sum = 0;
  for (let k = 0; k < padded.length; k += 4) sum = (sum + view.getUint32(k)) >>> 0;
  const at = 12 + 16 * i;
  for (let k = 0; k < 4; k++) directory.setUint8(at + k, tag.charCodeAt(k));
  directory.setUint32(at + 4, sum);
  directory.setUint32(at + 8, offset);
  directory.setUint32(at + 12, bytes.length);
  offset += padded.length;
  parts.push(Buffer.from(padded));
});
console.log(Buffer.concat([Buffer.from(directory.buffer), ...parts]).toString("base64"));
