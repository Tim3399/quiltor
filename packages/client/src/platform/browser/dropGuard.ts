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

/** Whether a dropped file has a use here. The chapter editor inserts a text file by itself. */
function takesFiles(target: Element): boolean {
  return target.matches("input[type=file]") || target.closest(".cm-editor") !== null;
}

function guard(event: DragEvent): void {
  const { dataTransfer, target } = event;
  if (event.defaultPrevented || !dataTransfer) return;
  const at = target instanceof Element ? target : document.documentElement;
  const { types } = dataTransfer;
  // A dragged picture of a page comes with its address as well: as a file it is refused first.
  const refused = types.includes("Files")
    ? !takesFiles(at)
    : types.includes("text/uri-list") && !takesText(at);
  if (!refused) return;
  event.preventDefault();
  // The pointer says that nothing will happen.
  if (event.type === "dragover") dataTransfer.dropEffect = "none";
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
