// PDFs with images stored in every way the extractor has to handle, written
// object by object so that each test knows the exact pixels that went in.

import { deflateSync } from "node:zlib";
import {
  PDFArray,
  PDFDocument,
  PDFName,
  PDFRawStream,
  type PDFDict,
  type PDFObject,
  type PDFPage,
  type PDFRef,
} from "pdf-lib";
import sharp from "sharp";

export interface Raw {
  data: Buffer;
  width: number;
  height: number;
}

/** Every pixel different from its neighbours, and no two edges alike. */
export function pattern(width: number, height: number, channels = 3): Raw {
  const data = Buffer.alloc(width * height * channels);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++)
      for (let c = 0; c < channels; c++)
        data[(y * width + x) * channels + c] = (x * 5 + y * 3 * (c + 1) + c * 60 + x * y) & 255;
  return { data, width, height };
}

/** Red, green, blue and white quarters: any turn or flip shows. */
export async function quarters(width = 120, height = 80): Promise<Buffer> {
  const w = width / 2;
  const h = height / 2;
  const block = (r: number, g: number, b: number, left: number, top: number) => ({
    input: { create: { width: w, height: h, channels: 3 as const, background: { r, g, b } } },
    left,
    top,
  });
  return sharp({ create: { width, height, channels: 3, background: "white" } })
    .composite([block(220, 0, 0, 0, 0), block(0, 200, 0, w, 0), block(0, 0, 220, 0, h)])
    .jpeg({ quality: 95 })
    .toBuffer();
}

type Entries = Record<string, PDFObject | string | number | boolean | (string | number)[]>;

export class PdfBuilder {
  private constructor(readonly doc: PDFDocument) {}
  static async create() {
    return new PdfBuilder(await PDFDocument.create());
  }

  stream(entries: Entries, bytes: Uint8Array): PDFRef {
    const { context } = this.doc;
    const dict = context.obj({}) as PDFDict;
    // A string stands for a PDF name; anything else is written as it is.
    const value = (v: Entries[string]): PDFObject =>
      typeof v === "string"
        ? PDFName.of(v)
        : Array.isArray(v)
          ? (context.obj(v.map((x) => (typeof x === "string" ? PDFName.of(x) : x))) as PDFArray)
          : (context.obj(v as never) as PDFObject);
    for (const [k, v] of Object.entries(entries)) dict.set(PDFName.of(k), value(v));
    return context.register(PDFRawStream.of(dict, bytes));
  }

  image(entries: Entries, bytes: Uint8Array): PDFRef {
    return this.stream({ Type: "XObject", Subtype: "Image", BitsPerComponent: 8, ...entries }, bytes);
  }

  flate(raw: Raw, colorSpace: PDFObject | string, extra: Entries = {}): PDFRef {
    return this.image(
      { Width: raw.width, Height: raw.height, ColorSpace: colorSpace, Filter: "FlateDecode", ...extra },
      deflateSync(raw.data),
    );
  }

  async jpeg(bytes: Buffer, colorSpace: PDFObject | string = "DeviceRGB", extra: Entries = {}) {
    const { width, height } = await sharp(bytes).metadata();
    return this.image(
      { Width: width!, Height: height!, ColorSpace: colorSpace, Filter: "DCTDecode", ...extra },
      bytes,
    );
  }

  /** A page that runs `content`, with these named resources. */
  page(content: string | Buffer, resources: Record<string, Record<string, PDFRef>> = {}): PDFPage {
    const page = this.doc.addPage([400, 400]);
    page.node.set(PDFName.of("Resources"), this.doc.context.obj(resources as never));
    page.node.set(PDFName.of("Contents"), this.stream({}, Buffer.from(content)));
    return page;
  }

  /** The usual case: one image, 200 points wide. */
  show(image: PDFRef, matrix = "200 0 0 150 50 50"): PDFPage {
    return this.page(`q ${matrix} cm /Im Do Q`, { XObject: { Im: image } });
  }

  async save(): Promise<Buffer> {
    return Buffer.from(await this.doc.save());
  }
}
