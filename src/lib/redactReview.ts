// The page before a longer document is exported: which pages have boxes, which
// don't, and what the search couldn't do.
//
// It states facts and leaves the decision to the person. No page is called
// done or checked because it has a box on it: a box says nothing about the
// rest of the page.

import { PATTERN_KINDS, type PatternKind } from "./findPatterns";

/** What a document's searches got through, for as long as it is open. */
export interface SearchLog {
  /** Remember one search: what for, and how many pages it got to. */
  add(query: string, kinds: PatternKind[], reached: number): void;
  /** What stopped before the last page, and the first page (0-based) missed. */
  missed(total: number): { what: string[]; from: number } | null;
  readonly any: boolean;
  reset(): void;
}

export function createSearchLog(): SearchLog {
  // By what was searched for, not by search: running a stopped one again to
  // the end makes good on it, whatever else is ticked the second time.
  let reach = new Map<string, { what: string; pages: number }>();
  return {
    add(query, kinds, reached) {
      const terms: [string, string][] = kinds.map((k) => [
        k,
        PATTERN_KINDS.find((p) => p.kind === k)!.noun[1],
      ]);
      if (query) terms.unshift([`text ${query.toLowerCase()}`, `“${query}”`]);
      for (const [key, what] of terms)
        reach.set(key, {
          what,
          pages: Math.max(reached, reach.get(key)?.pages ?? 0),
        });
    },
    missed(total) {
      const short = [...reach.values()].filter((r) => r.pages < total);
      if (!short.length) return null;
      return {
        what: short.map((r) => r.what),
        from: Math.min(...short.map((r) => r.pages)),
      };
    },
    get any() {
      return reach.size > 0;
    },
    reset() {
      reach = new Map();
    },
  };
}

export interface ReviewGroup {
  /** "3 pages with boxes" */
  title: string;
  note: string;
  /** 0-based. */
  pages: number[];
}

const some = (n: number) => `${n} ${n === 1 ? "page" : "pages"}`;

export function reviewGroups(
  /** How many boxes each page has. */
  boxes: number[],
  /** 0-based pages with no text the search could read. */
  unreadable: Set<number>,
  log: SearchLog,
): ReviewGroup[] {
  const all = boxes.map((_, i) => i);
  const marked = all.filter((i) => boxes[i]);
  const bare = all.filter((i) => !boxes[i]);
  const blind = all.filter((i) => unreadable.has(i));
  const missed = log.missed(boxes.length);
  const unsearched = missed ? all.slice(missed.from) : [];
  const groups: ReviewGroup[] = [
    {
      title: `${some(marked.length)} with boxes`,
      note: "Only what's under a box is removed. The rest of the page stays.",
      pages: marked,
    },
    {
      title: `${some(bare.length)} without boxes`,
      note: `Everything on ${bare.length === 1 ? "it" : "them"} will be in the copy.`,
      pages: bare,
    },
    {
      title: `${some(blind.length)} the search couldn't read`,
      note: `${blind.length === 1 ? "It may be a scan" : "They may be scans"}. Look through ${blind.length === 1 ? "it" : "them"} yourself.`,
      pages: blind,
    },
    {
      title: `${some(unsearched.length)} not fully searched`,
      note: `The search for ${list(missed?.what ?? [])} stopped before ${unsearched.length === 1 ? "it" : "them"}.`,
      pages: unsearched,
    },
  ];
  return groups.filter((g) => g.pages.length);
}

function list(what: string[]): string {
  if (what.length < 2) return what.join();
  return `${what.slice(0, -1).join(", ")} and ${what[what.length - 1]}`;
}

/** Draw the groups, each page a button that goes back to it in the editor. */
export function renderReview(
  root: HTMLElement,
  groups: ReviewGroup[],
  boxes: number[],
  onPage: (index: number) => void,
): void {
  root.replaceChildren(
    ...groups.map((g) => {
      const group = document.createElement("section");
      group.className = "review-group";
      const title = document.createElement("h3");
      title.textContent = g.title;
      const note = document.createElement("p");
      note.textContent = g.note;
      const ul = document.createElement("ul");
      ul.setAttribute("aria-label", `${g.title}: go to a page`);
      for (const i of g.pages) {
        const li = document.createElement("li");
        const b = document.createElement("button");
        b.type = "button";
        b.dataset.reviewPage = String(i + 1);
        b.textContent = String(i + 1);
        const n = boxes[i];
        b.setAttribute(
          "aria-label",
          `Page ${i + 1}, ${n ? `${n} ${n === 1 ? "box" : "boxes"}` : "no boxes"}`,
        );
        b.addEventListener("click", () => onPage(i));
        li.append(b);
        ul.append(li);
      }
      group.append(title, note, ul);
      return group;
    }),
  );
}
