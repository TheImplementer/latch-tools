// /heic-to-jpg/, with a real HEIC file (see heic-fixtures.ts).

import { describeConverter } from "./converter-suite";
import { plainHeic } from "./heic-fixtures";

describeConverter({
  path: "/heic-to-jpg/",
  file: {
    name: "IMG_4021.HEIC",
    mimeType: "image/heic",
    buffer: async () => plainHeic(),
  },
  saves: "IMG_4021.jpg",
  format: "jpeg",
  zipName: "converted-photos.zip",
  ext: ".heic",
  outExt: ".jpg",
  quality: 92,
  codec: "heic2any",
});
