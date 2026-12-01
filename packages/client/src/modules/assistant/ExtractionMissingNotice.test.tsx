import { render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
  I18nProvider,
  type MessageKey,
  readUiLocale,
  translateUiMessage,
  uiLocaleStorageKey,
} from "../../i18n";
import { ExtractionMissingNotice } from "./ExtractionMissingNotice";
import { resolveAssistantMessage } from "./formatting";
import type { AssistantReply, ExtractionMissing } from "./model";

const PERSON = {
  kind: "create_element" as const,
  tempId: "new:ada",
  element: { name: "Ada", type: "person" as const },
};
const SERVER_MESSAGE =
  "2 Vorschläge vorbereitet, aber nicht alles wurde gelesen. Was fehlt, steht im Hinweis. Jeder Vorschlag kann einzeln geprüft und übernommen werden.";

/** A partial reply, as it is sent: without a message key. */
function partial(
  missing: ExtractionMissing[],
  proposals: AssistantReply["proposals"] = [PERSON],
): AssistantReply {
  return {
    ok: true,
    message: SERVER_MESSAGE,
    mode: "world_extraction",
    proposals,
    sources: [],
    extraction: { chapterIds: ["c1"], chapterCount: 1, groupCount: 1, complete: false, missing },
  };
}

const entry = (patch: Partial<ExtractionMissing> = {}): ExtractionMissing => ({
  chapterId: "c1",
  chapterTitle: "Der Hafen",
  scope: "chapter",
  reason: "timeout",
  ...patch,
});

const show = (reply: AssistantReply) =>
  render(
    <I18nProvider>
      <ExtractionMissingNotice reply={reply} />
    </I18nProvider>,
  );
const lines = () =>
  within(screen.getByRole("status"))
    .getAllByRole("listitem")
    .map((item) => item.textContent);

afterEach(() => localStorage.removeItem(uiLocaleStorageKey));

describe("what a world extraction did not read (T-416)", () => {
  it("names every place and its reason", () => {
    show(
      partial([
        entry(),
        entry({ scope: "from", startsWith: "Am Abend kam", reason: "stopped" }),
        entry({ scope: "range", startsWith: "Der Regen", reason: "validation" }),
        entry({ scope: "note", reason: "engine" }),
        entry({ chapterId: "c2", reason: "not_picked_up" }),
        entry({ reason: "too_long" }),
        entry({ reason: "world_too_large" }),
        entry({ reason: "other" }),
      ]),
    );
    expect(lines()).toEqual([
      "„Der Hafen“, das ganze Kapitel (die KI hat zu lange gebraucht)",
      "„Der Hafen“, ab „Am Abend kam …“ bis zum Ende (die Aktualisierung wurde vorher beendet)",
      "„Der Hafen“, die Stelle ab „Der Regen …“ (die Antwort war nicht lesbar)",
      "Notiz zu „Der Hafen“ (die KI war nicht erreichbar)",
      "„Der Hafen“, das ganze Kapitel (kein offener Tab hat sie übernommen)",
      "„Der Hafen“, das ganze Kapitel (das Kapitel ist zu lang)",
      "„Der Hafen“, das ganze Kapitel (die Welt ist zu groß für die KI)",
      "„Der Hafen“, das ganze Kapitel (unerwarteter Fehler)",
    ]);
    const notice = screen.getByRole("status");
    expect(notice).toHaveTextContent(/^Nicht alles wurde gelesen\. ?Es fehlt:/);
    expect(notice).toHaveTextContent(
      /Die Vorschläge unten gelten für den Rest\. Um das Fehlende nachzuholen, starte „Welt aktualisieren“ für diese Kapitel noch einmal\.$/,
    );
    expect(within(notice).queryByRole("button")).toBeNull();
  });

  it("speaks of one chapter when only one has gaps, and not of proposals without any", () => {
    show(partial([entry(), entry({ scope: "note" })], []));
    const notice = screen.getByRole("status");
    expect(notice).toHaveTextContent(/für dieses Kapitel noch einmal\.$/);
    expect(notice).not.toHaveTextContent("Vorschläge unten");
  });

  it("is in English for an English interface", () => {
    localStorage.setItem(uiLocaleStorageKey, "en");
    show(partial([entry({ scope: "from", startsWith: "In the evening" })]));
    expect(screen.getByRole("status")).toHaveTextContent(
      /Not everything was read\. ?Missing: ?“Der Hafen”, from “In the evening …” to the end \(the AI took too long\) ?The proposals below cover the rest\. To catch up on what is missing, run “Update world” for this chapter once more\./,
    );
  });

  it("shortens a long title and a long place, at a word where there is one", () => {
    show(
      partial([
        entry({
          chapterTitle:
            "Wie der alte Lotse den Nebel über dem Hafen von Tarvik zum letzten Mal lichtete",
          scope: "range",
          startsWith: "Niemand hatte damals ahnen können wie lange der Nebel bleibt",
        }),
        entry({ chapterTitle: "x".repeat(80) }),
      ]),
    );
    expect(lines()).toEqual([
      "„Wie der alte Lotse den Nebel über dem Hafen von Tarvik zum …“, die Stelle ab „Niemand hatte damals ahnen können wie …“ (die KI hat zu lange gebraucht)",
      `„${"x".repeat(60)} …“, das ganze Kapitel (die KI hat zu lange gebraucht)`,
    ]);
  });

  it("shows the author's words as they are", () => {
    show(
      partial([
        entry({
          chapterTitle: "Preis: $& und {reason} {start}",
          scope: "from",
          startsWith: "$1 $$",
        }),
      ]),
    );
    expect(lines()).toEqual([
      "„Preis: $& und {reason} {start}“, ab „$1 $$ …“ bis zum Ende (die KI hat zu lange gebraucht)",
    ]);
  });

  it.each([
    [
      "de",
      /^Nicht alles wurde gelesen\. ?Welche Stellen fehlen, lässt sich nicht anzeigen\. Um das Fehlende nachzuholen, starte „Welt aktualisieren“ noch einmal\.$/,
    ],
    [
      "en",
      /^Not everything was read\. ?Which passages are missing cannot be shown\. To catch up on what is missing, run “Update world” once more\.$/,
    ],
  ])("says so when it cannot name the places (%s)", (locale, text) => {
    localStorage.setItem(uiLocaleStorageKey, locale);
    const reply = partial([]);
    const none = show(reply);
    expect(screen.getByRole("status")).toHaveTextContent(text);
    expect(screen.queryByRole("list")).toBeNull();
    none.unmount();
    const absent = { ...reply, extraction: { ...partial([]).extraction, missing: undefined } };
    show(absent as AssistantReply);
    expect(screen.getByRole("status")).toHaveTextContent(text);
  });

  it("lists what is readable and says that more is missing", () => {
    const reply = partial([entry()]);
    show({
      ...reply,
      extraction: { ...reply.extraction, missingUnreadable: true },
    } as AssistantReply);
    expect(lines()).toHaveLength(1);
    expect(screen.getByRole("status")).toHaveTextContent(
      /Welche Stellen fehlen, lässt sich nicht anzeigen\. Die Vorschläge unten gelten für den Rest\. Um das Fehlende nachzuholen, starte „Welt aktualisieren“ noch einmal\.$/,
    );
  });

  it("shows nothing for a complete reply", () => {
    const complete = partial([entry()]);
    const { container } = show({
      ...complete,
      extraction: { chapterIds: ["c1"], chapterCount: 1, groupCount: 1 },
    });
    expect(container).toBeEmptyDOMElement();
  });
});

describe("the sentence of a partial extraction", () => {
  const t = (key: MessageKey, params?: Record<string, string | number>) =>
    translateUiMessage(readUiLocale(), key, params);

  it("is chosen by `complete`, in the language of the interface", () => {
    localStorage.setItem(uiLocaleStorageKey, "en");
    expect(resolveAssistantMessage(partial([entry()], [PERSON, PERSON]), t)).toBe(
      "2 proposals prepared, but not everything was read. What is missing is in the note. Each proposal can be reviewed and applied individually.",
    );
    expect(resolveAssistantMessage(partial([entry()], []), t)).toBe(
      "Nothing new was found in the part that was read.",
    );
  });

  it("is the server's own for a client that does not know it", () => {
    // `formatting.ts` before T-416, word for word. A key it does not have throws; that is why
    // the reply carries none (F-416-5).
    const oldFormatting = (reply: AssistantReply) =>
      reply.messageKey ? t(reply.messageKey, { ...reply.messageParams }) : reply.message;
    const reply = partial([entry()]);
    expect(reply.messageKey).toBeUndefined();
    expect(oldFormatting(reply)).toBe(SERVER_MESSAGE);
    expect(() =>
      oldFormatting({
        ...reply,
        messageKey: "aKeyOfALaterVersion" as never,
        messageParams: { a: 1 },
      }),
    ).toThrow(TypeError);
  });
});
