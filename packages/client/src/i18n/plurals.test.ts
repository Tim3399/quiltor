import { describe, expect, it } from "vitest";
import { localePackages } from "../../../../locales";
import { translateUiMessage } from ".";
import type { MessageKey } from "./catalogs";

/** Each kind of thing the interface counts, with the key that says it and its words. */
const COUNTED: [MessageKey, string, string[], string[]][] = [
  ["nWords", "n", ["0 Wörter", "1 Wort", "2 Wörter"], ["0 words", "1 word", "2 words"]],
  [
    "nMoments",
    "n",
    ["0 Zeitpunkte", "1 Zeitpunkt", "2 Zeitpunkte"],
    ["0 moments", "1 moment", "2 moments"],
  ],
  [
    "nRelationships",
    "n",
    ["0 Beziehungen", "1 Beziehung", "2 Beziehungen"],
    ["0 relationships", "1 relationship", "2 relationships"],
  ],
  [
    "nElements",
    "n",
    ["0 Elemente", "1 Element", "2 Elemente"],
    ["0 elements", "1 element", "2 elements"],
  ],
  [
    "nChanges",
    "n",
    ["0 Änderungen", "1 Änderung", "2 Änderungen"],
    ["0 changes", "1 change", "2 changes"],
  ],
  [
    "storyboardNodeCount",
    "count",
    ["0 Elemente", "1 Element", "2 Elemente"],
    ["0 items", "1 item", "2 items"],
  ],
  [
    "nStandardPages",
    "n",
    ["0 Normseiten", "1 Normseite", "2 Normseiten"],
    ["0 standard pages", "1 standard page", "2 standard pages"],
  ],
];

/** Plural forms that must not follow a lone "1". */
const AFTER_ONE =
  /(?<![\d.,])1 (?:verwaiste |eigene |zusammengehörige |own |orphaned |timed |presence |standard )*(?:Zeitpunkte|Beziehungen|Elemente|Änderungen|Wörter|Normseiten|Tage|Quellen|Vorschläge|Schritte|Storyboards|Figuren|Hinweise|Zeitständen|Teilen|Einheiten|Verknüpfungen|Anwesenheits-Einträge|moments|relationships|elements|items|changes|words|pages|days|sources|proposals|steps|storyboards|characters|issues|states|parts|units|links|entries|chapters|matches)(?!\p{L})/u;

/** Keys whose number is never one here, or whose noun belongs to two numbers. */
const SAID_ELSEWHERE = [
  // Words added and removed share one noun.
  "statWords",
  "chapterTimelineWords",
  // A target of one word has a key of its own (wordsOfOne and the like).
  "wordGoalProgress",
  "wordsOfTarget",
  "todayWordsOfTarget",
  // Said for two chapters or more only.
  "timelineMomentUsedByChapters",
  "broadScopeMessage",
  // The length limit of a field, never one character.
  "proposalTooLong",
  "proposalCut",
  "proposalShorten",
  "proposalShortenAlias",
];

describe("counted things", () => {
  it("are singular for one and plural for none and two, in both languages", () => {
    for (const [key, name, de, en] of COUNTED) {
      for (const [count, expected] of de.entries()) {
        expect(translateUiMessage("de", key, { [name]: count })).toBe(expected);
        expect(translateUiMessage("en", key, { [name]: count })).toBe(en[count]);
      }
    }
  });

  it("no message says a plural after 1", () => {
    for (const { manifest, catalog } of localePackages) {
      const wrong = Object.entries(catalog as Record<string, string>)
        // These have a form of their own for one, which the caller picks.
        .filter(([key]) => !(`${key}One` in catalog) && !/(One|Many(NoDate)?)$/.test(key))
        // Words added and removed share one noun, which belongs to neither number alone.
        .filter(([key]) => !SAID_ELSEWHERE.includes(key))
        .map(([key, message]) => {
          const names = [...message.matchAll(/\{(\w+)/g)].map((match) => match[1]);
          const one = Object.fromEntries(names.map((name) => [name, 1]));
          return `${key}: ${translateUiMessage(manifest.locale as "de", key as MessageKey, one)}`;
        })
        .filter((text) => AFTER_ONE.test(text));
      expect(wrong, manifest.locale).toEqual([]);
    }
  });
});
