import { expect, it } from "vitest";
import { type MessageKey, translateUiMessage, type UiLocale } from "../../../i18n";
import { timelineMomentUsageText } from "./MomentHeader";

const translate =
  (locale: UiLocale) => (key: MessageKey, params?: Record<string, string | number>) =>
    translateUiMessage(locale, key, params);

it("quotes the chapters that use a moment with the marks of the interface language", () => {
  const chapters = [
    { id: "c1", title: "Die Ankunft" },
    { id: "c2", title: "" },
  ];
  expect(timelineMomentUsageText(translate("de"), chapters)).toContain(
    "(„Die Ankunft“, „Ohne Titel“)",
  );
  expect(timelineMomentUsageText(translate("en"), chapters)).toContain(
    "(“Die Ankunft”, “Untitled”)",
  );
});
