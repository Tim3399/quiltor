import { expect, it } from "vitest";
import { type MessageKey, translateUiMessage } from "../i18n";
import { deleteConfirmProps } from "./deleteConfirm";

const t = (key: MessageKey, params?: Record<string, string | number>) =>
  translateUiMessage("de", key, params);

it("names the action as title and confirm button and points to undo", () => {
  const props = deleteConfirmProps(t, "Figur löschen", "„Ada“ wird entfernt.");
  expect(props).toMatchObject({
    title: "Figur löschen",
    confirmLabel: "Figur löschen",
    description: "„Ada“ wird entfernt.",
    cancelLabel: "Abbrechen",
  });
  expect(props.supportingText).toMatch(/rückgängig/i);
});
