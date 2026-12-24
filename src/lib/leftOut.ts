// Which of the chosen files a list takes, and what is said about the rest.
// Nothing is dropped without a count, a name and a reason.

import type { ConverterStrings } from "./converterStrings";

export type Reason = "Type" | "Size" | "Duplicate" | "Limit" | "Mixed";
export type LeftOut = Map<Reason, string[]>;
export type LeftOutWords = Pick<
  ConverterStrings,
  "leftOut" | "andMore" | `reason${Reason}`
>;

/** Names listed for one reason before "and 7 more". */
const NAMES_SHOWN = 5;

/** One pass, so braces inside a filename are left alone. */
export const fill = (
  text: string,
  values: Record<string, string | number> = {},
) => text.replace(/\{(\w+)\}/g, (all, key) => String(values[key] ?? all));

/** Two folders can hold different files with one name. Only the same name,
 * size and date together count as the same file. */
const identity = (f: File) => JSON.stringify([f.name, f.size, f.lastModified]);

/** `kept` is what the list holds already. */
export function sortFiles(
  chosen: File[],
  limits: {
    kept?: File[];
    maxFiles: number;
    maxMB: number;
    accepts(file: File): boolean;
    /** Whether it can go in one batch with `first`. */
    matches?(file: File, first: File): boolean;
  },
): { added: File[]; left: LeftOut } {
  const kept = limits.kept ?? [];
  const added: File[] = [];
  const left: LeftOut = new Map();
  const seen = new Set(kept.map(identity));

  for (const file of chosen) {
    const first = kept[0] ?? added[0];
    let reason: Reason | undefined;
    if (!limits.accepts(file)) reason = "Type";
    else if (file.size > limits.maxMB * 1024 * 1024) reason = "Size";
    else if (seen.has(identity(file))) reason = "Duplicate";
    else if (first && limits.matches?.(file, first) === false) reason = "Mixed";
    else if (kept.length + added.length >= limits.maxFiles) reason = "Limit";

    if (reason) left.set(reason, [...(left.get(reason) ?? []), file.name]);
    else {
      seen.add(identity(file));
      added.push(file);
    }
  }
  return { added, left };
}

/**
 * List what was left out and why in a `.left-out` box, which is hidden when
 * nothing was. Returns the same thing as a sentence, to be read out.
 */
export function showLeftOut(
  box: HTMLElement,
  left: LeftOut,
  total: number,
  words: LeftOutWords,
): string {
  const n = [...left.values()].flat().length;
  box.hidden = !n;
  if (!n) return "";
  const heading = document.createElement("p");
  const { one, other } = words.leftOut;
  heading.textContent = `${fill(n === 1 ? one : other, { n, total })}.`;
  const reasons = [...left].map(([reason, names]) => {
    const shown = names.slice(0, NAMES_SHOWN).join(", ");
    const more = names.length - NAMES_SHOWN;
    const item = document.createElement("li");
    item.textContent =
      `${words[`reason${reason}`]} (${names.length}): ${shown}` +
      (more > 0 ? ` ${fill(words.andMore, { n: more })}` : "");
    return item;
  });
  const list = document.createElement("ul");
  list.append(...reasons);
  box.replaceChildren(heading, list);
  return [heading, ...reasons].map((e) => e.textContent).join(" ");
}
