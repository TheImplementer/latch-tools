/** How many characters at the end of a long name always stay on screen. */
const TAIL = 12;

/**
 * Shows a file's name in a `.file-name` element. The name goes in as text, in
 * two parts: global.css lets the start shrink to an ellipsis, so cutting a long
 * name never hides the end that tells IMG_0012 from IMG_0013.
 *
 * `added` is what a tool puts on the end of every name it saves, such as
 * "-600x750". It is kept on top of the characters that tell the files apart.
 */
export function showName(el: HTMLElement, name: string, added = ""): void {
  const letters = [...name];
  const cut = Math.max(0, letters.length - TAIL - added.length);
  const part = (className: string, text: string[]) => {
    const span = document.createElement("span");
    span.className = className;
    span.textContent = text.join("");
    return span;
  };
  el.title = name;
  el.replaceChildren(
    part("name-start", letters.slice(0, cut)),
    part("name-end", letters.slice(cut)),
  );
}
