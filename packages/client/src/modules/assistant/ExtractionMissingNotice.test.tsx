import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  I18nProvider,
  type MessageKey,
  readUiLocale,
  translateUiMessage,
  uiLocaleStorageKey,
} from "../../i18n";
import { ExtractionMissingAnnouncement, ExtractionMissingNotice } from "./ExtractionMissingNotice";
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
        entry({ reason: "context_too_large" }),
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
      "„Der Hafen“, das ganze Kapitel (zu viel Text auf einmal für diese KI)",
      "„Der Hafen“, das ganze Kapitel (unerwarteter Fehler)",
    ]);
    const notice = screen.getByRole("status");
    expect(notice).toHaveTextContent(/^Nicht alles wurde gelesen\. ?Es fehlt:/);
    expect(notice).toHaveTextContent(
      /Die Vorschläge unten gelten für den Rest\. Um das Fehlende nachzuholen, starte „Welt aktualisieren“ für diese Kapitel noch einmal\. Bei zu langen Kapiteln hilft das nicht\. Teile sie vorher in kürzere auf\. Wo der Text zu viel für die KI war, hilft das nicht, eine andere KI vielleicht\.$/,
    );
    expect(within(notice).queryByRole("button")).toBeNull();
  });

  it.each<[string, ExtractionMissing["reason"][], string, string]>([
    [
      "too long",
      ["too_long"],
      "Teile lange Kapitel in kürzere auf und starte „Welt aktualisieren“ dafür noch einmal.",
      "Split long chapters into shorter ones and run “Update world” for them once more.",
    ],
    [
      "two of them too long",
      ["too_long", "too_long"],
      "Teile lange Kapitel in kürzere auf und starte „Welt aktualisieren“ dafür noch einmal.",
      "Split long chapters into shorter ones and run “Update world” for them once more.",
    ],
    [
      "too much for the AI",
      ["context_too_large"],
      "Ein neuer Start hilft hier nicht, eine andere KI vielleicht.",
      "Starting again does not help here, another AI may.",
    ],
    [
      "one too long, one too much for the AI",
      ["context_too_large", "too_long"],
      "Teile lange Kapitel in kürzere auf und starte „Welt aktualisieren“ dafür noch einmal. Wo der Text zu viel für die KI war, hilft das nicht, eine andere KI vielleicht.",
      "Split long chapters into shorter ones and run “Update world” for them once more. That does not help where the text was too much for the AI, but another AI may.",
    ],
    [
      "too much for the AI beside a timeout",
      ["context_too_large", "timeout"],
      "Um das Fehlende nachzuholen, starte „Welt aktualisieren“ für dieses Kapitel noch einmal. Wo der Text zu viel für die KI war, hilft das nicht, eine andere KI vielleicht.",
      "To catch up on what is missing, run “Update world” for this chapter once more. That does not help where the text was too much for the AI, but another AI may.",
    ],
    [
      "too long before a timeout",
      ["too_long", "timeout"],
      "Um das Fehlende nachzuholen, starte „Welt aktualisieren“ für dieses Kapitel noch einmal. Bei zu langen Kapiteln hilft das nicht. Teile sie vorher in kürzere auf.",
      "To catch up on what is missing, run “Update world” for this chapter once more. That does not help with chapters that are too long. Split them into shorter ones first.",
    ],
    [
      "too long after a timeout",
      ["timeout", "too_long"],
      "Um das Fehlende nachzuholen, starte „Welt aktualisieren“ für dieses Kapitel noch einmal. Bei zu langen Kapiteln hilft das nicht. Teile sie vorher in kürzere auf.",
      "To catch up on what is missing, run “Update world” for this chapter once more. That does not help with chapters that are too long. Split them into shorter ones first.",
    ],
    [
      "a timeout",
      ["timeout"],
      "Um das Fehlende nachzuholen, starte „Welt aktualisieren“ für dieses Kapitel noch einmal.",
      "To catch up on what is missing, run “Update world” for this chapter once more.",
    ],
  ])("advises what can help: %s (F-416-11)", (_, reasons, de, en) => {
    for (const [locale, text] of [
      ["de", de],
      ["en", en],
    ]) {
      localStorage.setItem(uiLocaleStorageKey, locale);
      const { unmount } = show(
        partial(
          reasons.map((reason) => entry({ reason })),
          [],
        ),
      );
      const paragraphs = screen.getByRole("status").querySelectorAll("p");
      expect(paragraphs[paragraphs.length - 1].textContent).toBe(text);
      unmount();
    }
  });

  it("offers to go on from the first part without an answer (T-346)", () => {
    const onResume = vi.fn();
    const at = (reasons: ExtractionMissing["reason"][], disabled = false) => (
      <I18nProvider>
        <ExtractionMissingNotice
          reply={partial(
            reasons.map((reason) => entry({ reason })),
            [],
          )}
          resume={{ part: 4, disabled, onResume }}
        />
      </I18nProvider>
    );
    const last = () => {
      const paragraphs = screen.getByRole("status").querySelectorAll("p");
      return paragraphs[paragraphs.length - 1].textContent;
    };
    const { rerender } = render(at(["timeout"]));
    const hint =
      "„Weiter ab Teil 4“ behält, was davor gelesen wurde. Haben sich Kapitel, Welt, KI oder Sprache geändert, beginnt die KI von vorn, ebenso nach einem Update oder nach 7 Tagen.";
    expect(last()).toBe(hint);
    fireEvent.click(screen.getByRole("button", { name: "Weiter ab Teil 4" }));
    expect(onResume).toHaveBeenCalledTimes(1);

    rerender(at(["timeout", "too_long"], true));
    expect(last()).toBe(
      `${hint} Bei zu langen Kapiteln hilft das nicht. Teile sie vorher in kürzere auf.`,
    );
    expect(screen.getByRole("button", { name: "Weiter ab Teil 4" })).toBeDisabled();
    rerender(at([]));
    expect(last()).toBe(hint);
  });

  it("shows five places and folds the rest (F-416-14)", () => {
    const places = (count: number) =>
      partial(Array.from({ length: count }, (_, i) => entry({ chapterTitle: `Kapitel ${i + 1}` })));
    const five = show(places(5));
    expect(lines()).toHaveLength(5);
    expect(document.querySelector("details")).toBeNull();
    five.unmount();
    show(places(8));
    const details = document.querySelector("details");
    expect(details).not.toHaveAttribute("open");
    expect(details?.querySelector("summary")).toHaveTextContent("und 3 weitere");
    const folded = [...(details?.querySelectorAll("li") ?? [])].map((item) => item.textContent);
    expect(folded[0]).toContain("Kapitel 6");
    expect(folded).toHaveLength(3);
    expect(document.querySelectorAll(".assistant-missing li")).toHaveLength(8);
  });

  it("is announced by a region that was there before the reply (F-416-15)", () => {
    const at = (reply?: AssistantReply) => (
      <I18nProvider>
        <ExtractionMissingAnnouncement reply={reply} />
      </I18nProvider>
    );
    const { rerender, unmount } = render(at());
    const region = screen.getByRole("status");
    expect(region).toBeEmptyDOMElement();
    rerender(at(partial([entry()])));
    expect(screen.getByRole("status")).toBe(region);
    expect(region).toHaveTextContent("Nicht alles wurde gelesen.");
    rerender(at({ ...partial([]), extraction: null }));
    expect(region).toBeEmptyDOMElement();
    unmount();
    // Of an earlier visit, and the notice itself: to be read, not announced.
    const old = render(at(partial([entry()])));
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
    old.unmount();
    show(partial([entry()]));
    expect(screen.getByRole("status")).toHaveAttribute("aria-live", "off");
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
      "Nicht alles wurde gelesen.",
      "Die Vorschläge unten gelten für den Rest. ",
      "Was fehlt, ließ sich nicht feststellen. Starte „Welt aktualisieren“ für deine Auswahl noch einmal.",
    ],
    [
      "en",
      "Not everything was read.",
      "The proposals below cover the rest. ",
      "What is missing could not be determined. Run “Update world” for your selection again.",
    ],
  ])("says so when it cannot name the places (%s)", (locale, title, rest, text) => {
    localStorage.setItem(uiLocaleStorageKey, locale);
    const check = (reply: AssistantReply, expected: string) => {
      const { unmount } = show(reply);
      expect(screen.getByRole("status")).toHaveTextContent(`${title}${expected}`);
      expect(screen.queryByRole("list")).toBeNull();
      expect(screen.queryByText(/^(Es fehlt|Missing):$/)).toBeNull();
      unmount();
    };
    const reply = partial([]);
    check(reply, rest + text);
    check(partial([], []), text);
    // The decoder turns nothing readable into an empty list; here it is absent.
    const absent = { ...reply, extraction: { ...reply.extraction, missing: undefined } };
    check(absent as AssistantReply, rest + text);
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
    expect(resolveAssistantMessage(partial([entry()]), t)).toBe(
      "1 proposal prepared, but not everything was read. What is missing is in the note. Each proposal can be reviewed and applied individually.",
    );
    expect(resolveAssistantMessage(partial([entry()], []), t)).toBe(
      "Nothing new was found in the part that was read.",
    );
  });

  it("knows one proposal, also of a complete extraction (F-416-13)", () => {
    const summary = (proposals: AssistantReply["proposals"]) =>
      resolveAssistantMessage(
        {
          ...partial([], proposals),
          extraction: undefined,
          messageKey: "batchSummary",
          messageParams: { chapters: 2, groups: 2, proposals: proposals.length },
        },
        t,
      );
    expect(summary([PERSON])).toContain("2 Kapitel verarbeitet, 1 Vorschlag vorbereitet.");
    expect(summary([PERSON, PERSON])).toContain("verarbeitet, 2 Vorschläge vorbereitet.");
    localStorage.setItem(uiLocaleStorageKey, "en");
    expect(summary([PERSON])).toContain("Prepared 1 proposal.");
    localStorage.removeItem(uiLocaleStorageKey);
    expect(resolveAssistantMessage(partial([entry()]), t)).toMatch(/^1 Vorschlag vorbereitet, /);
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
