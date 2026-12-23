// /jfif-to-jpg/: a JPEG under a .jfif, .jif or .jpe name comes out as .jpg.

import { describeConverter, twoTone } from "./converter-suite";

describeConverter({
  path: "/jfif-to-jpg/",
  // No MIME type: Windows often has none for .jfif, so the name has to do.
  file: {
    name: "holiday.photo.jfif",
    mimeType: "",
    buffer: () => twoTone().jpeg({ quality: 95 }).toBuffer(),
  },
  saves: "holiday.photo.jpg",
  format: "jpeg",
  zipName: "jfif-to-jpg.zip",
  ext: ".jfif",
  outExt: ".jpg",
  quality: 92,
});
