// -----------------------------------------------------------------------
// Undo for the redaction editors, over any number of pages or images.
//
// The history compares rather than records. It keeps a copy of every surface's
// boxes as they were after the last change; commit() looks at what is
// different now and stores that as one step. Whoever made the change (a drag,
// a search, a bulk copy, the face finder) doesn't have to describe it, so a
// new way of editing can't forget to make itself undoable.
// -----------------------------------------------------------------------

import { ensureIds, sameBox, type Rect } from "./regions";

/** A PDF page or an image: anything that carries boxes. */
export interface Surface {
  regions: Rect[];
}

export interface Step<S extends Surface> {
  /** What was done, to follow the word "Undid": "moving a box on page 2". */
  label: string;
  /** The surface on screen when it happened, so undo can go back there. */
  view: S;
  /** Only the surfaces that changed, as they were before. */
  before: Map<S, Rect[]>;
}

export interface RegionHistory<S extends Surface> {
  /**
   * Store everything that changed since the last commit as one step. Returns
   * false, and stores nothing, if nothing did.
   *
   * Two commits in quick succession with the same `mergeKey` become one step:
   * holding an arrow key down is one move, not forty.
   */
  commit(label: string, view: S, mergeKey?: string): boolean;
  /** Put back the last step. Returns it, or null if there is nothing left. */
  undo(): Step<S> | null;
  canUndo(): boolean;
  /** Forget everything: a different document is on screen. */
  reset(): void;
}

const MERGE_MS = 1000;

const snapshot = (rs: Rect[]): Rect[] => rs.map((r) => ({ ...r }));

function same(a: Rect[], b: Rect[]): boolean {
  return (
    a.length === b.length &&
    a.every((r, i) => sameBox(r, b[i]) && r.found === b[i].found)
  );
}

export function createHistory<S extends Surface>(
  surfaces: () => S[],
): RegionHistory<S> {
  let known = new Map<S, Rect[]>();
  let steps: Step<S>[] = [];
  let lastKey: string | undefined;
  let lastAt = 0;

  return {
    commit(label, view, mergeKey) {
      const before = new Map<S, Rect[]>();
      for (const s of surfaces()) {
        ensureIds(s.regions);
        const was = known.get(s) ?? [];
        if (!same(was, s.regions)) before.set(s, was);
        known.set(s, snapshot(s.regions));
      }
      if (!before.size) return false;

      const now = Date.now();
      const merge =
        mergeKey !== undefined &&
        mergeKey === lastKey &&
        now - lastAt < MERGE_MS &&
        steps.length > 0;
      // The earlier step already holds how things were before the first of them.
      if (!merge) steps.push({ label, view, before });
      lastKey = mergeKey;
      lastAt = now;
      return true;
    },

    undo() {
      const step = steps.pop();
      lastKey = undefined;
      if (!step) return null;
      for (const [s, was] of step.before) {
        s.regions = snapshot(was);
        known.set(s, snapshot(was));
      }
      return step;
    },

    canUndo: () => steps.length > 0,

    reset() {
      known = new Map();
      steps = [];
      lastKey = undefined;
    },
  };
}
