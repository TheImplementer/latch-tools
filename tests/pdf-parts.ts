// PDFs that need the files pdf.js only downloads when a page calls for them:
// character maps, symbol fonts, picture decoders and colour profiles.

import type { PDFDocument, PDFPage, PDFRef } from "pdf-lib";
import sharp from "sharp";

export type Lib = typeof import("pdf-lib");

/** Draw `text` in a Japanese font that isn't in the file, which needs a CMap. */
export function japanese(lib: Lib, doc: PDFDocument, page: PDFPage, text: string, x: number, y: number) {
  const { context: ctx } = doc;
  const descriptor = ctx.register(
    ctx.obj({
      Type: "FontDescriptor", FontName: "KozMinPro-Regular", Flags: 4, FontBBox: [-195, -272, 1110, 1075],
      ItalicAngle: 0, Ascent: 880, Descent: -120, CapHeight: 740, StemV: 80,
    }),
  );
  const cid = ctx.register(
    ctx.obj({
      Type: "Font", Subtype: "CIDFontType0", BaseFont: "KozMinPro-Regular", FontDescriptor: descriptor, DW: 1000,
      CIDSystemInfo: { Registry: lib.PDFString.of("Adobe"), Ordering: lib.PDFString.of("Japan1"), Supplement: 4 },
    }),
  );
  const font = ctx.register(
    ctx.obj({
      Type: "Font", Subtype: "Type0", BaseFont: "KozMinPro-Regular-UniJIS-UCS2-H", Encoding: "UniJIS-UCS2-H",
      DescendantFonts: [cid],
    }),
  );
  page.node.setFontDictionary(lib.PDFName.of("FJ"), font);
  const hex = [...text].map((c) => c.charCodeAt(0).toString(16).padStart(4, "0")).join("");
  page.pushOperators(
    lib.beginText(),
    lib.setFontAndSize("FJ", 14),
    lib.moveText(x, y),
    lib.showText(lib.PDFHexString.of(hex)),
    lib.endText(),
  );
}

/** A fax picture, which pdf.js reads with its JBIG2 decoder. */
export async function fax(lib: Lib, doc: PDFDocument, page: PDFPage) {
  const [w, h] = [400, 120];
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="100%" height="100%" fill="#fff"/>
    <path d="M20 20h90v80h-90zM140 30l80 60M240 20h20v80h-20zM290 20h20v80h-20zM340 20h20v80h-20z" stroke="#000" stroke-width="8"/></svg>`;
  const tiff = await sharp(Buffer.from(svg)).flatten({ background: "#fff" }).toColourspace("b-w").tiff({ compression: "ccittfax4", bitdepth: 1 }).toBuffer();
  const le = tiff.toString("latin1", 0, 2) === "II";
  const u16 = (o: number) => (le ? tiff.readUInt16LE(o) : tiff.readUInt16BE(o));
  const u32 = (o: number) => (le ? tiff.readUInt32LE(o) : tiff.readUInt32BE(o));
  const tags = new Map<number, { type: number; count: number; at: number }>();
  const ifd = u32(4);
  for (let i = 0; i < u16(ifd); i++) {
    const at = ifd + 2 + i * 12;
    tags.set(u16(at), { type: u16(at + 2), count: u32(at + 4), at: at + 8 });
  }
  const first = (tag: number) => {
    const t = tags.get(tag)!;
    if (t.count !== 1) throw new Error("expected a single strip");
    return t.type === 3 ? u16(t.at) : u32(t.at);
  };
  const data = tiff.subarray(first(273), first(273) + first(279));
  const image = doc.context.register(
    doc.context.stream(data, {
      Type: "XObject", Subtype: "Image", Width: w, Height: h, BitsPerComponent: 1, ColorSpace: "DeviceGray",
      Filter: "CCITTFaxDecode", DecodeParms: { K: -1, Columns: w, Rows: h, BlackIs1: first(262) === 1 },
    }),
  );
  page.node.setXObject(lib.PDFName.of("Fax"), image);
  page.pushOperators(
    lib.pushGraphicsState(),
    lib.concatTransformationMatrix(w, 0, 0, h, 60, 500),
    lib.drawObject("Fax"),
    lib.popGraphicsState(),
  );
}

function show(lib: Lib, page: PDFPage, name: string, image: PDFRef, [x, y, w, h]: number[]) {
  page.node.setXObject(lib.PDFName.of(name), image);
  page.pushOperators(
    lib.pushGraphicsState(),
    lib.concatTransformationMatrix(w, 0, 0, h, x, y),
    lib.drawObject(name),
    lib.popGraphicsState(),
  );
}

/** Red on the left, blue on the right, 48 x 32, stored as JPEG 2000. */
const JPX = Buffer.from(
    "/0//UQAvAAAAAAAwAAAAIAAAAAAAAAAAAAAAMAAAACAAAAAAAAAAAAADBwEBBwEBBwEB/1IADAAAAAEBBQQEAAD/XAAjIncedup2" +
    "6na8bwBvAG7iZ0xnTGdkUANQA1BFV9JX0ldh/2QAEQABS2FrYWR1LXY1LjIuMf+QAAoAAAAAAPwAAf+Tx+QICL3dP8P1BAmEbEHP" +
    "7AgEe+PVwHxgQALD7wIAB1nD4AQDwD5goBD/Ds93wPsBwAy7DVQUAYPB94OAEP8QTsQvB8B8wkAc+CdnVVL3yRjB9gYAHEwlNyVR" +
    "94Br6wu5w+8PABz4J2dVUvfK4NSGgTRpKcD4w4AsXLpmY/Vex9giACuwxPoF9Tkq5ZoXqxEoO4E0x9gqACxcumZj9WWtQAJYDCJf" +
    "edWUFPMq4sB8A4BLIsclKe7Aw+kuAEp2xT/YV5wz1QeH1x5MFeiCwN8UGr6kw+kwAEsixyUp7sNAhAClBIOhlGiB3FoGO8bIyP/Z",
  "base64",
);

export function jpeg2000(lib: Lib, doc: PDFDocument, page: PDFPage, at = [330, 300, 192, 128]) {
  const image = doc.context.stream(JPX, {
    Type: "XObject", Subtype: "Image", Width: 48, Height: 32, BitsPerComponent: 8, ColorSpace: "DeviceRGB",
    Filter: "JPXDecode",
  });
  show(lib, page, "Jpx", doc.context.register(image), at);
}

/** A picture in printing colours, which needs the CMYK profile. */
export function cmykPicture(lib: Lib, doc: PDFDocument, page: PDFPage, at = [60, 300, 200, 100]) {
  const [w, h] = [40, 20];
  const data = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) data.set(i % w < w / 2 ? [230, 50, 0, 25] : [0, 200, 220, 10], i * 4);
  const image = doc.context.flateStream(data, {
    Type: "XObject", Subtype: "Image", Width: w, Height: h, BitsPerComponent: 8, ColorSpace: "DeviceCMYK",
  });
  show(lib, page, "Cmyk", doc.context.register(image), at);
}

/** One page that needs every one of them, so that a tool's preview does too. */
export async function needsEverything(): Promise<Uint8Array> {
  const lib = await import("pdf-lib");
  const doc = await lib.PDFDocument.create();
  doc.setTitle("Needs everything");
  const page = doc.addPage([595, 842]);
  page.drawText("Plain heading", { x: 60, y: 780, size: 20, font: await doc.embedFont(lib.StandardFonts.Helvetica) });
  japanese(lib, doc, page, "ANNUAL REPORT", 60, 740);
  page.drawText("αβγδε", { x: 60, y: 700, size: 24, font: await doc.embedFont(lib.StandardFonts.Symbol) });
  page.drawText("✔✖★", { x: 260, y: 700, size: 24, font: await doc.embedFont(lib.StandardFonts.ZapfDingbats) });
  await fax(lib, doc, page);
  cmykPicture(lib, doc, page);
  jpeg2000(lib, doc, page);
  page.drawRectangle({ x: 60, y: 200, width: 200, height: 40, color: lib.cmyk(0.9, 0.2, 0, 0.1) });
  return doc.save();
}
