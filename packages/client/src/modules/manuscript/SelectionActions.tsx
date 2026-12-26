import { type MutableRefObject, useRef } from "react";
import { Button, SelectionMenu } from "../../design";
import { useI18n } from "../../i18n";
import { shortcut } from "../../shared";
import type { ManuscriptEditorHandle } from "./ManuscriptEditor";
import type { WorkspaceSelection, WritingTool } from "./workspaceTypes";
import "./SelectionActions.css";

interface SelectionActionsProps {
  editorRef: MutableRefObject<ManuscriptEditorHandle | null>;
  selection: WorkspaceSelection | null;
  liveSelection: WorkspaceSelection | null;
  open: boolean;
  selectionTool: WritingTool;
  onClose: () => void;
  onCopy: (text: string) => Promise<boolean>;
  onOpenWritingTool: (tool: WritingTool) => void;
}

export function SelectionActions({
  editorRef,
  selection,
  liveSelection,
  open,
  selectionTool,
  onClose,
  onCopy,
  onOpenWritingTool,
}: SelectionActionsProps) {
  const { locale, t } = useI18n();
  const anchorRef = useRef<HTMLButtonElement>(null);

  return (
    <>
      <Button
        ref={anchorRef}
        className="selection-anchor"
        appearance="ghost"
        tabIndex={-1}
        aria-hidden="true"
        style={
          selection
            ? {
                left: selection.rect.left,
                top: selection.rect.top,
                width: selection.rect.width,
                height: selection.rect.height,
              }
            : undefined
        }
        onFocus={() => editorRef.current?.focus()}
      >
        <span />
      </Button>
      <SelectionMenu
        anchorRef={anchorRef}
        open={open && !!liveSelection}
        label={t("writingSelectionActions")}
        onClose={onClose}
        actions={[
          {
            id: "cut",
            label: t("cut"),
            shortcut: shortcut("X", locale),
            run: () => {
              if (liveSelection) {
                const { from, to, text } = liveSelection;
                void onCopy(text).then((ok) => {
                  if (ok) editorRef.current?.cut(from, to);
                });
              }
            },
          },
          {
            id: "copy",
            label: t("copy"),
            shortcut: shortcut("C", locale),
            run: () => {
              if (liveSelection) void onCopy(liveSelection.text);
            },
          },
          {
            id: "bold",
            label: t("formatBold"),
            shortcut: shortcut("B", locale),
            separatorBefore: true,
            run: () => {
              if (liveSelection) editorRef.current?.toggleMark("bold", liveSelection);
            },
          },
          {
            id: "italic",
            label: t("formatItalic"),
            shortcut: shortcut("I", locale),
            run: () => {
              if (liveSelection) editorRef.current?.toggleMark("italic", liveSelection);
            },
          },
          {
            id: "lookup",
            label: t("lookup"),
            separatorBefore: true,
            run: () => onOpenWritingTool("lookup"),
          },
          { id: "synonyms", label: t("synonyms"), run: () => onOpenWritingTool("synonyms") },
          { id: "translate", label: t("translate"), run: () => onOpenWritingTool("translate") },
          { id: "more", label: t("writingMore"), run: () => onOpenWritingTool(selectionTool) },
        ]}
      />
    </>
  );
}
