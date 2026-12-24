// A made-up bank statement to try the redaction tool on, built in the browser.
// Loaded only when somebody asks for it.
//
// Page 1 has something for every kind of search. Page 2 repeats the name and
// the account number inside a picture, where search can't see them, on a page
// that otherwise has ordinary text. Only looking at it finds those.
//
// Nothing here may belong to anyone, and it has to stay that way:
//   - email: example.com is reserved for examples (RFC 2606)
//   - phone: 01632 960xxx is the range Ofcom keeps for drama
//   - card: 4111 1111 1111 1111 is the usual test number, never issued
//   - no range is reserved for sort codes, account numbers or IBANs, so these
//     use 00-00-00, 12345678 and a bank code of XXXX, which is no bank's. The
//     IBAN's check digits are right, or search would pass over it.

import type { PDFFont, PDFPage } from "pdf-lib";
import { loadPart } from "./loadPart";
import { canvasToBlob } from "./pdfRaster";
import { makeCanvas, releaseCanvas } from "./regions";

const NAME = "Robin Sample";
const ACCOUNT = "12345678";
const WHEN = new Date(Date.UTC(2025, 3, 1));

const A4: [number, number] = [595, 842];
const LEFT = 50;
const RIGHT = 545;

type Row = [
  date: string,
  details: string,
  out: string,
  paidIn: string,
  balance: string,
];
const PAGE_1: Row[] = [
  ["1 Mar", "Balance brought forward", "", "", "1,204.50"],
  ["3 Mar", "Rent, Example Lettings", "650.00", "", "554.50"],
  ["7 Mar", "Card payment, Example Grocer", "42.18", "", "512.32"],
  ["11 Mar", `Transfer to ${NAME}, savings`, "100.00", "", "412.32"],
  ["14 Mar", "Salary, Example Employer", "", "1,850.00", "2,262.32"],
  ["18 Mar", "Card payment, Example Pharmacy", "12.40", "", "2,249.92"],
];
const PAGE_2: Row[] = [
  ["21 Mar", "Card payment, Example Bookshop", "18.99", "", "2,230.93"],
  ["24 Mar", "Paid in at a branch, slip below", "", "120.00", "2,350.93"],
  ["31 Mar", "Balance carried forward", "", "", "2,350.93"],
];

export async function makeExampleStatement(): Promise<File> {
  const { PDFDocument, StandardFonts, rgb } = await loadPart(
    () => import("pdf-lib"),
  );
  const doc = await PDFDocument.create();
  doc.setTitle("Example statement");
  doc.setCreationDate(WHEN);
  doc.setModificationDate(WHEN);
  const plain = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const ink = rgb(0.13, 0.15, 0.2);
  const line = rgb(0.75, 0.77, 0.8);

  const write = (
    p: PDFPage,
    s: string,
    x: number,
    y: number,
    size = 10,
    font = plain,
  ) => p.drawText(s, { x, y, size, font, color: ink });
  const writeTo = (
    p: PDFPage,
    s: string,
    right: number,
    y: number,
    font: PDFFont = plain,
  ) => write(p, s, right - font.widthOfTextAtSize(s, 10), y, 10, font);
  const rule = (p: PDFPage, y: number) =>
    p.drawLine({
      start: { x: LEFT, y },
      end: { x: RIGHT, y },
      thickness: 0.75,
      color: line,
    });

  function sheet(n: number): PDFPage {
    const p = doc.addPage(A4);
    p.drawRectangle({
      x: 0,
      y: 806,
      width: A4[0],
      height: 36,
      color: rgb(1, 0.92, 0.6),
    });
    write(
      p,
      "EXAMPLE. Every detail on this statement is made up.",
      LEFT,
      819,
      12,
      bold,
    );
    write(p, "Made-up Bank", LEFT, 762, 20, bold);
    writeTo(p, "1 to 31 March 2025", RIGHT, 768);
    writeTo(p, `Page ${n} of 2`, RIGHT, 753);
    return p;
  }

  /** Returns where the table ended. */
  function table(p: PDFPage, top: number, rows: Row[]): number {
    const cols = [390, 465, RIGHT];
    let y = top;
    write(p, "Date", LEFT, y, 10, bold);
    write(p, "Details", 105, y, 10, bold);
    ["Paid out", "Paid in", "Balance"].forEach((s, i) =>
      writeTo(p, s, cols[i], y, bold),
    );
    rule(p, y - 7);
    for (const [date, details, ...sums] of rows) {
      y -= 24;
      write(p, date, LEFT, y);
      write(p, details, 105, y);
      sums.forEach((s, i) => s && writeTo(p, s, cols[i], y));
      rule(p, y - 8);
    }
    return y;
  }

  const one = sheet(1);
  [NAME, "1 Example Street", "Exampletown"].forEach((s, i) =>
    write(one, s, LEFT, 716 - i * 15),
  );
  write(one, "Your account", LEFT, 648, 13, bold);
  [
    ["Account name", NAME],
    ["Sort code", "00-00-00"],
    ["Account number", ACCOUNT],
    ["IBAN", "GB92 XXXX 0000 0012 3456 78"],
    ["Debit card", "4111 1111 1111 1111"],
    ["Email", "robin.sample@example.com"],
    ["Phone", "01632 960123"],
  ].forEach(([label, value], i) => {
    write(one, `${label}:`, LEFT, 626 - i * 18);
    write(one, value, 150, 626 - i * 18);
  });
  write(one, "Payments", LEFT, 474, 13, bold);
  table(one, 450, PAGE_1);

  const two = sheet(2);
  write(two, "Payments, continued", LEFT, 712, 13, bold);
  const end = table(two, 688, PAGE_2);
  write(two, "Paying-in slip, 24 March", LEFT, end - 50, 10, bold);
  const slip = await doc.embedJpg(await (await drawSlip()).arrayBuffer());
  two.drawImage(slip, { x: LEFT, y: end - 270, width: 440, height: 205 });

  return new File([(await doc.save()) as BlobPart], "example-statement.pdf", {
    type: "application/pdf",
    lastModified: WHEN.getTime(),
  });
}

/** A slip filled in by hand and scanned, not quite straight. */
async function drawSlip(): Promise<Blob> {
  const { canvas, ctx } = makeCanvas(1320, 615);
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, 1320, 615);
  ctx.translate(660, 307);
  ctx.rotate(-0.02);
  ctx.fillStyle = "#f3efe2";
  ctx.strokeStyle = "#8a8778";
  ctx.lineWidth = 3;
  ctx.fillRect(-630, -275, 1260, 550);
  ctx.strokeRect(-630, -275, 1260, 550);
  ctx.fillStyle = "#4b4a42";
  ctx.font = "bold 38px sans-serif";
  ctx.fillText("Paying-in slip", -590, -205);
  ctx.fillText("EXAMPLE", 400, -205);
  ["Name", "Account number", "Amount"].forEach((label, i) => {
    const y = -95 + i * 130;
    ctx.fillStyle = "#4b4a42";
    ctx.font = "32px sans-serif";
    ctx.fillText(label, -590, y);
    ctx.fillRect(-300, y + 14, 860, 2);
    ctx.fillStyle = "#1c3f94";
    ctx.font = "italic 62px cursive";
    ctx.fillText([NAME, ACCOUNT, "£120.00"][i], -280, y);
  });
  const jpeg = await canvasToBlob(canvas, "image/jpeg", 0.85);
  releaseCanvas(canvas);
  return jpeg;
}
