// Every tool and guide on the site, once. The homepage directory, its search
// and the footer all read from here, so a new page needs one record and can't
// be in one list and missing from another. tests/catalogue.spec.ts fails if a
// page in src/pages has no record.
//
// Order matters: groups and the records in them are shown as written.

export type GroupId =
  | "redact"
  | "photo-privacy"
  | "pdf"
  | "convert"
  | "email"
  | "gif"
  | "utilities"
  | "guides";

export interface Group {
  id: GroupId;
  name: string;
  /**
   * How many records the homepage shows before the rest go in a disclosure.
   * Left out, all of them are shown.
   */
  visible?: number;
  /** What's inside the disclosure, for someone deciding whether to open it. */
  hint?: string;
}

export interface Tool {
  /** Stable, and the same as the page's file name in src/pages. */
  id: string;
  href: string;
  locale: "en" | "es";
  /** For a translated page: the id of the page it translates. */
  translationOf?: string;
  type: "tool" | "guide";
  group: GroupId;
  name: string;
  /** The small label beside the name, lower case. */
  format: string;
  /** One line on what it does. Say only what the page itself can back up. */
  purpose: string;
  /** Other words people search for. Matched word by word, never shown. */
  aliases: string;
  /** Ids of the pages to offer next, best first. */
  related: string[];
}

export const groups: Group[] = [
  { id: "redact", name: "Redact documents and images" },
  { id: "photo-privacy", name: "Photo privacy" },
  { id: "pdf", name: "Other PDF tasks" },
  {
    id: "convert",
    name: "Convert images",
    visible: 6,
    hint: "AVIF, JPEG XL, SVG, CR2 and more",
  },
  {
    id: "email",
    name: "Email files",
    visible: 0,
    hint: "EML, MSG, winmail.dat, RPMSG",
  },
  { id: "gif", name: "GIFs", visible: 0, hint: "Size, speed, frames, MP4" },
  {
    id: "utilities",
    name: "Archives and utilities",
    visible: 0,
    hint: "RAR, passport photos, Base64",
  },
  {
    id: "guides",
    name: "Guides",
    visible: 0,
    hint: "Word, undoing redaction, JFIF, JPEG XL",
  },
];

type Entry = Omit<Tool, "href" | "locale" | "type" | "group"> &
  Partial<Pick<Tool, "locale" | "type">>;

const entries: Record<GroupId, Entry[]> = {
  redact: [
    {
      id: "redact-pdf",
      name: "Redact a PDF",
      format: "pdf · redact",
      purpose: "Black out details and remove the text underneath",
      aliases:
        "hide text cover up black bar censor blackout remove text document contract court legal gdpr",
      related: [
        "check-pdf-redaction",
        "unredact-pdf",
        "redact-bank-statement",
        "redact-tax-return",
      ],
    },
    {
      id: "redact-bank-statement",
      name: "Redact a bank statement",
      format: "pdf · statement",
      purpose:
        "Hide account details and transactions, keep your income readable",
      aliases:
        "hide text account number sort code iban landlord mortgage rent proof of income transactions",
      related: [
        "redact-pdf",
        "redact-tax-return",
        "check-pdf-redaction",
        "unredact-pdf",
      ],
    },
    {
      id: "redact-tax-return",
      name: "Redact a tax return",
      format: "pdf · tax",
      purpose:
        "Black out Social Security numbers and bank details before you share it",
      aliases: "ssn social security number 1040 irs w2 hide",
      related: [
        "redact-pdf",
        "redact-bank-statement",
        "check-pdf-redaction",
        "unredact-pdf",
      ],
    },
    {
      id: "redact-outlook-email",
      name: "Redact an Outlook email",
      format: "pdf · email",
      purpose: "Black out names and addresses in an email before sharing",
      aliases: "hide text message msg eml",
      related: [
        "redact-pdf",
        "redact-word-document",
        "check-pdf-redaction",
        "unredact-pdf",
      ],
    },
    {
      id: "subject-access-request-redaction",
      name: "Redact a SAR response",
      format: "pdf · sar",
      purpose: "What to take out of a subject access request response, and how",
      aliases: "dsar gdpr data protection third party guide",
      related: [
        "redact-pdf",
        "check-pdf-redaction",
        "unredact-pdf",
        "redact-word-document",
      ],
    },
    {
      id: "redact-image",
      name: "Redact an image",
      format: "image · redact",
      purpose: "Black out details permanently, with nothing left underneath",
      aliases:
        "hide text cover up black bar censor blackout screenshot photo picture jpg png",
      related: ["redact-pdf", "blur-image", "pixelate-image", "blur-face"],
    },
    {
      id: "check-pdf-redaction",
      name: "Check a redacted PDF",
      format: "pdf · check",
      purpose: "Find pages where text is still sitting under a black box",
      aliases: "verify test redaction checker black box unredact copy paste",
      related: [
        "redact-pdf",
        "unredact-pdf",
        "redact-word-document",
        "remove-metadata-from-pdf",
      ],
    },
  ],
  "photo-privacy": [
    {
      id: "blur-face",
      name: "Blur a face",
      format: "photo · blur",
      purpose: "Hide someone's identity before sharing a photo",
      aliases:
        "people person child faces anonymise anonymize hide photo picture",
      related: [
        "blur-image",
        "pixelate-image",
        "blur-license-plate",
        "redact-image",
      ],
    },
    {
      id: "blur-license-plate",
      name: "Blur a license plate",
      format: "photo · blur",
      purpose: "Hide a number plate in a vehicle photo",
      aliases:
        "number plate licence car registration reg vrm hide photo picture",
      related: ["blur-image", "blur-face", "pixelate-image", "redact-image"],
    },
    {
      id: "blur-image",
      name: "Blur part of an image",
      format: "image · blur",
      purpose: "Blur a face, logo, text or anything else you box over",
      aliases: "photo picture screenshot background",
      related: [
        "blur-face",
        "blur-license-plate",
        "pixelate-image",
        "redact-image",
      ],
    },
    {
      id: "pixelate-image",
      name: "Pixelate an image",
      format: "image · pixelate",
      purpose: "Censor names and faces with pixel blocks",
      aliases: "mosaic pixelated blur photo picture screenshot",
      related: [
        "blur-image",
        "blur-face",
        "blur-license-plate",
        "redact-image",
      ],
    },
    {
      id: "remove-exif",
      name: "Remove photo metadata",
      format: "photo · gps",
      purpose: "Strip location, camera and other hidden details",
      aliases: "exif gps photo picture geotag clean delete",
      related: ["heic-to-jpg", "webp-to-png", "resize-image", "exif-viewer"],
    },
    {
      id: "exif-viewer",
      name: "View photo metadata",
      format: "photo · exif",
      purpose: "See the location, date and camera details stored in a photo",
      aliases: "exif gps where was this photo taken picture image",
      related: [
        "remove-exif",
        "blur-face",
        "blur-license-plate",
        "heic-to-jpg",
      ],
    },
  ],
  pdf: [
    {
      id: "sign-pdf",
      name: "Sign a PDF",
      format: "pdf · sign",
      purpose: "Draw or type a signature, or use a picture of one, and place it on any page",
      aliases:
        "signature esign e-signature electronic fill initials contract form",
      related: ["flatten-pdf", "redact-pdf", "remove-metadata-from-pdf"],
    },
    {
      id: "flatten-pdf",
      name: "Flatten a PDF",
      format: "pdf · flatten",
      purpose:
        "Fix form fields and layers in place. It keeps the content; redact to remove it",
      aliases: "fillable form fields annotations lock print",
      related: [
        "redact-pdf",
        "remove-metadata-from-pdf",
        "redact-image",
        "remove-exif",
      ],
    },
    {
      id: "remove-metadata-from-pdf",
      name: "Remove PDF metadata",
      format: "pdf · metadata",
      purpose:
        "Clear the author, edit history and earlier versions hidden in a PDF",
      aliases: "properties hidden data clean strip delete",
      related: [
        "pdf-metadata-viewer",
        "redact-pdf",
        "check-pdf-redaction",
        "remove-exif",
      ],
    },
    {
      id: "pdf-metadata-viewer",
      name: "View and edit PDF metadata",
      format: "pdf · view",
      purpose:
        "Read a PDF's title, author and dates, and change the ones you want",
      aliases: "properties change title author created date exif",
      related: [
        "remove-metadata-from-pdf",
        "exif-viewer",
        "redact-pdf",
        "flatten-pdf",
      ],
    },
    {
      id: "extract-images-from-pdf",
      name: "Extract images from a PDF",
      format: "pdf · images",
      purpose: "Save the pictures inside a PDF as JPG or PNG",
      aliases: "photos pictures save get out",
      related: ["redact-pdf", "exif-viewer", "pdf-metadata-viewer"],
    },
  ],
  convert: [
    {
      id: "heic-to-jpg",
      name: "HEIC to JPG",
      format: ".heic → .jpg",
      purpose: "Make iPhone photos easy to open and share",
      aliases: "convert converter jpeg heif apple",
      related: ["heic-to-png", "remove-exif", "png-to-jpg"],
    },
    {
      id: "webp-to-jpg",
      name: "WebP to JPG",
      format: ".webp → .jpg",
      purpose: "Turn WebP into a compact, shareable JPG",
      aliases: "convert converter jpeg",
      related: ["webp-to-png", "png-to-jpg", "jpg-to-webp", "svg-to-jpg"],
    },
    {
      id: "webp-to-png",
      name: "WebP to PNG",
      format: ".webp → .png",
      purpose: "Turn WebP back into a universal PNG",
      aliases: "convert converter",
      related: ["avif-to-png", "jxl-to-png", "webp-to-avif", "svg-to-png"],
    },
    {
      id: "png-to-jpg",
      name: "PNG to JPG",
      format: ".png → .jpg",
      purpose: "Smaller JPGs from PNGs, with quality control",
      aliases: "convert converter jpeg",
      related: ["png-to-avif", "png-to-webp", "jfif-to-jpg", "svg-to-jpg"],
    },
    {
      id: "jfif-to-jpg",
      name: "JFIF to JPG",
      format: ".jfif → .jpg",
      purpose: "Fix a .jfif so any app can open it",
      aliases: "convert converter jpeg jif",
      related: ["png-to-jpg", "heic-to-jpg", "jfif-to-png", "jfif-to-webp"],
    },
    {
      id: "tiff-to-jpg",
      name: "TIFF to JPG",
      format: ".tiff → .jpg",
      purpose: "Turn TIFF scans and photos into JPGs, every page included",
      aliases: "convert converter jpeg tif scan",
      related: ["tiff-to-png", "redact-image", "resize-image"],
    },
    {
      id: "heic-to-png",
      name: "HEIC to PNG",
      format: ".heic → .png",
      purpose: "iPhone photos to PNG for editing",
      aliases: "convert converter heif apple",
      related: ["heic-to-jpg", "remove-exif", "webp-to-png"],
    },
    {
      id: "cr2-to-jpg",
      name: "CR2 to JPG",
      format: ".cr2 → .jpg",
      purpose: "Canon RAW photos to JPG, CR3 included, up to 200 at once",
      aliases: "camera cr3 eos convert converter jpeg",
      related: ["resize-image", "heic-to-jpg", "remove-exif"],
    },
    {
      id: "svg-to-png",
      name: "SVG to PNG",
      format: ".svg → .png",
      purpose: "Turn an SVG into a PNG with transparency, at the size you pick",
      aliases: "convert converter vector logo",
      related: ["svg-to-jpg", "webp-to-png", "png-to-jpg"],
    },
    {
      id: "svg-to-jpg",
      name: "SVG to JPG",
      format: ".svg → .jpg",
      purpose: "Turn an SVG into a JPG at 1×, 2×, 4× or a width you set",
      aliases: "convert converter jpeg vector logo",
      related: ["svg-to-png", "png-to-jpg", "avif-to-jpg"],
    },
    {
      id: "png-to-webp",
      name: "PNG to WebP",
      format: ".png → .webp",
      purpose: "Smaller PNGs for the web, transparency kept",
      aliases: "convert converter",
      related: ["webp-to-png", "jpg-to-webp", "avif-to-webp"],
    },
    {
      id: "jpg-to-webp",
      name: "JPG to WebP",
      format: ".jpg → .webp",
      purpose: "Shrink JPG photos to lighter WebP files",
      aliases: "convert converter jpeg",
      related: ["webp-to-jpg", "png-to-webp", "jpg-to-avif"],
    },
    {
      id: "webp-a-png",
      locale: "es",
      translationOf: "webp-to-png",
      name: "WebP a PNG",
      format: ".webp → .png",
      purpose: "El convertidor de WebP a PNG, en español",
      aliases: "spanish espanol convertir convertidor imagen",
      related: ["avif-to-png", "jxl-to-png", "webp-to-avif"],
    },
    {
      id: "avif-to-jpg",
      name: "AVIF to JPG",
      format: ".avif → .jpg",
      purpose: "Open AVIF images anywhere as a JPG",
      aliases: "convert converter jpeg",
      related: ["avif-to-png", "jxl-to-jpg", "avif-to-webp"],
    },
    {
      id: "avif-to-png",
      name: "AVIF to PNG",
      format: ".avif → .png",
      purpose: "AVIF to PNG, with transparency kept",
      aliases: "convert converter",
      related: ["avif-to-jpg", "jxl-to-png", "png-to-avif", "svg-to-png"],
    },
    {
      id: "avif-to-webp",
      name: "AVIF to WebP",
      format: ".avif → .webp",
      purpose: "AVIF to widely-supported WebP",
      aliases: "convert converter",
      related: ["webp-to-avif", "avif-to-png", "png-to-webp"],
    },
    {
      id: "png-to-avif",
      name: "PNG to AVIF",
      format: ".png → .avif",
      purpose: "Much smaller PNGs with the modern AVIF codec",
      aliases: "convert converter",
      related: ["jpg-to-avif", "avif-to-png", "webp-to-avif"],
    },
    {
      id: "jpg-to-avif",
      name: "JPG to AVIF",
      format: ".jpg → .avif",
      purpose: "Turn JPGs into AVIFs, usually much smaller",
      aliases: "convert converter jpeg",
      related: ["png-to-avif", "avif-to-jpg", "png-to-jpg"],
    },
    {
      id: "webp-to-avif",
      name: "WebP to AVIF",
      format: ".webp → .avif",
      purpose: "Compress WebP further with the AV1 codec",
      aliases: "convert converter",
      related: ["avif-to-webp", "png-to-avif", "webp-to-png"],
    },
    {
      id: "jxl-to-jpg",
      name: "JXL to JPG",
      format: ".jxl → .jpg",
      purpose: "Open JPEG XL files as a universal JPG",
      aliases: "convert converter jpeg jpeg xl jpegxl",
      related: ["jpg-to-jxl", "jxl-to-png", "avif-to-jpg", "jpeg-xl"],
    },
    {
      id: "jxl-to-png",
      name: "JXL to PNG",
      format: ".jxl → .png",
      purpose: "JPEG XL to a PNG most apps can open",
      aliases: "convert converter jpeg xl jpegxl",
      related: ["png-to-jxl", "jxl-to-jpg", "avif-to-png", "jpeg-xl"],
    },
    {
      id: "png-to-jxl",
      name: "PNG to JXL",
      format: ".png → .jxl",
      purpose: "Smaller PNGs as JPEG XL, transparency kept",
      aliases: "convert converter jpeg xl jpegxl",
      related: ["jpg-to-jxl", "jxl-to-png", "jpeg-xl"],
    },
    {
      id: "jpg-to-jxl",
      name: "JPG to JXL",
      format: ".jpg → .jxl",
      purpose: "Encode JPG photos to modern JPEG XL",
      aliases: "convert converter jpeg jpeg xl jpegxl",
      related: ["png-to-jxl", "jxl-to-jpg", "jpeg-xl"],
    },
    {
      id: "jfif-to-png",
      name: "JFIF to PNG",
      format: ".jfif → .png",
      purpose: "Turn a .jfif into a PNG for editing",
      aliases: "convert converter jif",
      related: ["jfif-to-jpg", "webp-to-png", "heic-to-png", "jfif-to-webp"],
    },
    {
      id: "jfif-to-webp",
      name: "JFIF to WebP",
      format: ".jfif → .webp",
      purpose: "Turn a .jfif into a WebP for the web",
      aliases: "convert converter jif",
      related: ["jfif-to-jpg", "jfif-to-png", "webp-to-jpg"],
    },
    {
      id: "tiff-to-png",
      name: "TIFF to PNG",
      format: ".tiff → .png",
      purpose: "Lossless copies of TIFF scans, faxes and line art",
      aliases: "convert converter tif scan",
      related: ["tiff-to-jpg", "redact-image", "png-to-webp"],
    },
  ],
  email: [
    {
      id: "eml-to-pdf",
      name: "EML to PDF",
      format: ".eml → .pdf",
      purpose: "Open an EML file, save its attachments, keep it as a PDF",
      aliases:
        "email message mail open viewer convert attachments apple mail thunderbird",
      related: ["msg-to-pdf", "winmail-dat-opener", "redact-outlook-email"],
    },
    {
      id: "msg-to-pdf",
      name: "MSG to PDF",
      format: ".msg → .pdf",
      purpose: "Open an Outlook MSG file without Outlook",
      aliases: "email message mail open viewer convert attachments",
      related: ["eml-to-pdf", "winmail-dat-opener", "redact-outlook-email"],
    },
    {
      id: "winmail-dat-opener",
      name: "winmail.dat opener",
      format: "winmail.dat",
      purpose: "Get the real attachments out of a winmail.dat",
      aliases: "email mail attachment outlook tnef open",
      related: ["eml-to-pdf", "msg-to-pdf", "redact-outlook-email"],
    },
    {
      id: "rpmsg-file",
      type: "guide",
      name: "Open an RPMSG file",
      format: ".rpmsg · guide",
      purpose: "How to read a message.rpmsg you can't open",
      aliases: "email mail outlook protected encrypted message guide open",
      related: ["msg-to-pdf", "eml-to-pdf", "winmail-dat-opener"],
    },
  ],
  gif: [
    {
      id: "gif-compressor",
      name: "GIF compressor",
      format: "gif · smaller",
      purpose: "Make a GIF smaller when it is too big to send",
      aliases:
        "compress reduce size shrink optimise optimize animation discord",
      related: [
        "gif-to-mp4",
        "gif-speed-changer",
        "gif-to-frames",
        "resize-image",
      ],
    },
    {
      id: "gif-speed-changer",
      name: "GIF speed changer",
      format: "gif · speed",
      purpose: "Speed up or slow down a GIF without losing quality",
      aliases: "faster slower animation slow motion",
      related: ["gif-compressor", "gif-to-mp4", "gif-to-frames"],
    },
    {
      id: "gif-to-mp4",
      name: "GIF to MP4",
      format: ".gif → .mp4",
      purpose: "Turn an animated GIF into a video, timing intact",
      aliases: "video convert animation movie convert converter",
      related: ["gif-compressor", "gif-speed-changer", "gif-to-frames"],
    },
    {
      id: "gif-to-frames",
      name: "GIF to frames",
      format: "gif · frames",
      purpose: "Save the frames of a GIF as PNG or JPG pictures",
      aliases: "split extract images animation",
      related: ["gif-to-mp4", "gif-speed-changer", "gif-compressor"],
    },
  ],
  utilities: [
    {
      id: "rar-to-zip",
      name: "RAR to ZIP",
      format: ".rar → .zip",
      purpose: "Open a RAR anywhere, even a locked or split one",
      aliases: "unrar extract unzip archive winrar 7zip open password",
      related: ["winmail-dat-opener", "extract-images-from-pdf", "remove-exif"],
    },
    {
      id: "resize-image",
      name: "Resize for passport & visa",
      format: "photo · resize",
      purpose: "Crop to passport, visa and LinkedIn presets",
      aliases: "photo picture size crop dimensions linkedin headshot id",
      related: ["blur-face", "redact-image", "pixelate-image", "remove-exif"],
    },
    {
      id: "image-to-base64",
      name: "Image to Base64",
      format: "base64",
      purpose: "Encode an image to a Base64 data URI",
      aliases: "data url css embed photo picture encoder",
      related: ["base64-to-image", "resize-image", "png-to-webp"],
    },
    {
      id: "base64-to-image",
      name: "Base64 to Image",
      format: "base64",
      purpose: "Decode a Base64 string back into an image",
      aliases: "data url decode decoder photo picture",
      related: ["image-to-base64", "png-to-jpg", "resize-image"],
    },
  ],
  guides: [
    {
      id: "redact-word-document",
      type: "guide",
      name: "Redact in Word",
      format: ".docx · guide",
      purpose:
        "How to take the text out of a Word document before you share it",
      aliases: "docx doc microsoft office hide text guide",
      related: [
        "redact-pdf",
        "check-pdf-redaction",
        "remove-metadata-from-pdf",
        "redact-outlook-email",
      ],
    },
    {
      id: "unredact-pdf",
      type: "guide",
      name: "Can redaction be undone?",
      format: "pdf · guide",
      purpose:
        "How to unredact a PDF, and when nothing can bring the text back",
      aliases: "unredact reveal recover remove black box undo guide",
      related: ["check-pdf-redaction", "redact-pdf", "redact-word-document"],
    },
    {
      id: "unblur-license-plate",
      type: "guide",
      name: "Can blur be undone?",
      format: "blur · guide",
      purpose:
        "Whether you can unblur a license plate, and why most tools fail",
      aliases: "unblur deblur number plate licence reveal recover undo guide",
      related: ["blur-license-plate", "redact-image", "pixelate-image"],
    },
    {
      id: "jfif-file",
      type: "guide",
      name: "What is a JFIF file?",
      format: ".jfif · guide",
      purpose: "Why your download is a .jfif, and how to open or rename it",
      aliases: "jif jpg jpeg open rename guide",
      related: ["jfif-to-jpg", "jfif-to-png", "jfif-to-webp"],
    },
    {
      id: "jpeg-xl",
      type: "guide",
      name: "What is JPEG XL?",
      format: ".jxl · guide",
      purpose: "What opens a .jxl file, and when the format is worth using",
      aliases: "jpegxl browser support open viewer guide",
      related: ["jxl-to-png", "jxl-to-jpg", "png-to-jxl", "jpg-to-jxl"],
    },
  ],
};

export const tools: Tool[] = groups.flatMap(({ id: group }) =>
  entries[group].map((entry) => ({
    locale: "en" as const,
    type: "tool" as const,
    ...entry,
    group,
    href: `/${entry.id}/`,
  })),
);

export const inGroup = (group: GroupId) =>
  tools.filter((t) => t.group === group);

/** Look a page up by id. Throws at build time, so a typo can't ship a dead link. */
export function tool(id: string): Tool {
  const found = tools.find((t) => t.id === id);
  if (!found) throw new Error(`No tool "${id}" in src/data/tools.ts`);
  return found;
}
