import { loadPart } from "./loadPart";

export interface NamedBlob {
  /** Unique within the batch: see uniqueName() in outputNames.ts. */
  name: string;
  blob: Blob;
}

/** Hand a finished file to the browser's downloads. */
export function saveBlob({ name, blob }: NamedBlob): void {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
}

/**
 * Pack files into one ZIP. JSZip is fetched on the first call, so this throws
 * PartLoadError when that download fails, and an ordinary error when the
 * packing itself does. Either way the files passed in are untouched.
 */
export async function zipFiles(
  files: NamedBlob[],
  onProgress?: (percent: number) => void,
): Promise<Blob> {
  const { default: JSZip } = await loadPart(() => import("jszip"));
  const zip = new JSZip();
  for (const f of files) zip.file(f.name, f.blob);
  return zip.generateAsync({ type: "blob" }, (m) =>
    onProgress?.(Math.round(m.percent)),
  );
}

/** What a button says while its ZIP is being made. */
export const packing = (percent: number) => `Making the ZIP… ${percent}%`;

/** The job each busy button is doing. */
const jobs = new WeakMap<HTMLElement, { current(): boolean }>();

/**
 * Show a job's progress on the button that started it.
 *
 * Until it ends the button ignores presses. It is marked aria-disabled, not
 * `disabled`, which would drop keyboard focus on the floor. Its label comes
 * back afterwards, unless the work was dropped: then the label is no longer
 * this job's to set, and the button is free for the next one straight away.
 *
 * Resolves to undefined for a press that was ignored and for a dropped job.
 * What `work` throws is passed on, except once dropped.
 */
export async function withProgress<T>(
  button: HTMLElement,
  options: {
    label: HTMLElement;
    /** The first thing to show and to read out. */
    start: string;
    say(message: string): void;
    /** False once the files this is for have been dropped. */
    current(): boolean;
  },
  work: (show: (text: string) => void) => Promise<T>,
): Promise<T | undefined> {
  const { label, start, say, current } = options;
  if (jobs.get(button)?.current()) return;
  const job = { current };
  jobs.set(button, job);
  const release = () => {
    if (jobs.get(button) !== job) return;
    jobs.delete(button);
    button.removeAttribute("aria-disabled");
  };
  const show = (text: string) => {
    if (current()) label.textContent = text;
    else release();
  };

  const before = label.textContent;
  button.setAttribute("aria-disabled", "true");
  show(start);
  say(start);
  try {
    const result = await work(show);
    return current() ? result : undefined;
  } catch (e) {
    if (current()) throw e;
  } finally {
    if (current()) label.textContent = before;
    release();
  }
}
