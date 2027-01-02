import type { Translate } from "../i18n";
import { shortcut } from "./shortcut";

/**
 * The one confirmation for deleting a whole element of a world area: it carries the action as its
 * title and its confirm button ("Figur löschen"), names the consequences and points to undo
 * (styleguide 7.4).
 */
export function deleteConfirmProps(t: Translate, title: string, description: string) {
  return {
    title,
    description,
    confirmLabel: title,
    supportingText: t("undoHint", { shortcut: shortcut("Z", t) }),
    closeLabel: t("closeDialog"),
    cancelLabel: t("cancel"),
  };
}
