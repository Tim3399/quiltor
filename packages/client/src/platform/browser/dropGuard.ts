/** Input types in which a dropped address has a use. */
const TEXT_INPUTS = new Set(["text", "search", "url"]);

/** Whether the browser would insert a dropped address here as text. */
function takesText(target: Element): boolean {
  if (target instanceof HTMLInputElement)
    return TEXT_INPUTS.has(target.type) && !target.readOnly && !target.disabled;
  if (target instanceof HTMLTextAreaElement) return !target.readOnly && !target.disabled;
  const editable = target.closest("[contenteditable]");
  return editable !== null && editable.getAttribute("contenteditable") !== "false";
}

/** Whether the chapter editor inserts a dropped text file here. */
function isOpenChapter(target: Element): boolean {
  return target.closest("[contenteditable]")?.matches(".cm-content[contenteditable=true]") ?? false;
}

function guard(event: DragEvent): void {
  const { dataTransfer, target } = event;
  if (event.defaultPrevented || !dataTransfer) return;
  // Firefox can name the text itself as the place.
  const place = target instanceof Text ? target.parentElement : target;
  const at = place instanceof Element ? place : document.documentElement;
  const { types } = dataTransfer;
  // A dragged picture of a page comes with its address as well: it counts as a file.
  const files = types.includes("Files");
  if (files) {
    // The browser fills a file field itself, but not once the page has taken the drag.
    if (at.matches("input[type=file]:not(:disabled)")) return;
  } else if (!types.includes("text/uri-list") || takesText(at)) return;
  event.preventDefault();
  // An open chapter gets its `drop` only because of the line above. Elsewhere the pointer says
  // that nothing will happen.
  if (event.type === "dragover" && !(files && isOpenChapter(at))) dataTransfer.dropEffect = "none";
}

/**
 * Keeps the app's page when a file or a link is dropped beside a field that takes it (T-277). The
 * browser would open it in place of the page, with what was typed since the last save; in the
 * desktop window there would be no way back. What the app drags itself is handled before.
 */
export function installDropGuard(): void {
  window.addEventListener("dragover", guard);
  window.addEventListener("drop", guard);
}
