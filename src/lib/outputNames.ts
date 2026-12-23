/**
 * Hand out a filename nothing else in this batch is using.
 *
 * scan.jif and scan.jfif both become scan.jpg, and in a ZIP the second would
 * silently replace the first. The comparison ignores case because macOS and
 * Windows treat Scan.jpg and scan.jpg as the same file when the ZIP is opened.
 *
 * `taken` belongs to the caller and is updated here: use one Set per batch.
 */
export function uniqueName(name: string, taken: Set<string>): string {
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  let out = name;
  for (let n = 2; taken.has(out.toLowerCase()); n++) out = `${stem} (${n})${ext}`;
  taken.add(out.toLowerCase());
  return out;
}
