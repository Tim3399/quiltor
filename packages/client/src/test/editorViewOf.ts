import { EditorView } from "@codemirror/view";

/** The CodeMirror view an element belongs to, for example its textbox. */
export function editorViewOf(element: Element | null) {
  const root = element?.closest<HTMLElement>(".cm-editor");
  if (!root) throw new Error("CodeMirror root missing");
  const view = EditorView.findFromDOM(root);
  if (!view) throw new Error("CodeMirror view missing");
  return view;
}
