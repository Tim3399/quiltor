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

/** Placeholders that stand for a name, a date or a text, not for a number of things. */
const NO_NUMBER =
  /^(?:name|kind|field|id|momentId|from|word|family|world|label|titles|counts|shortcut|code|time|date|version|value|excerpt|unit)$/;

/** Words behind a number that are the same for one and for many, or do not name the things. */
const SAME_FOR_ONE = {
  de: /^(?:Kapitel|Treffer|Zeichen|von|bis|px|erkannt|ersetzt|ausgelassen|zurückgestellt|im|auf|weitere)$/,
  en: /^(?:of|px|detected|replaced|left|set|in|on|more)$/,
};

/** Messages with a plain plural behind a number that is never one there. */
const NEVER_ONE: Partial<Record<MessageKey, string>> = {
  statWords: "words added and removed share one noun",
  statLines: "lines added and removed share one noun",
  statBreaks: "breaks added and removed share one noun",
  chapterTimelineWords: "words added and removed share one noun",
  wordGoalProgress: "the caller takes wordGoalProgressOfOne",
  wordsOfTarget: "the caller takes wordsOfOne",
  todayWordsOfTarget: "the caller takes todayWordsOfOne",
  draftsExpiring: "the caller takes draftExpiring",
  placeMapPlaceCount: "the caller takes placeMapOnePlace",
  deletePlaceBlockedManyChildren: "the caller takes deletePlaceBlockedOneChild",
  gardenPicture: "the caller takes gardenPictureYoung or gardenPictureFirst",
  timelineMomentUsedByChapters: "the caller takes timelineMomentUsedByChapter",
  timelineMomentUsedByChapter: "the placeholder is the title of the chapter",
  timelineMomentUsedNotePlural: "the caller takes timelineMomentUsedNote",
  timelineMomentUsedNote: "the placeholder is the title of the chapter",
  wordGoalRange: "the placeholder is the end of a range",
  gardenMinimumRange: "the placeholder is the end of a range",
  manuscriptImportSplitChapter: "the placeholder is the number of the chapter",
  manuscriptImportSplitBefore: "the placeholder is the number of the paragraph",
  writingDataInsufficientSpace: "the placeholder is a size with its unit",
  backupAutoSentence: "the server backs up every 5 minutes and keeps 40",
  proposalTooLong: "the length limit of a field",
  proposalCut: "the length limit of a field",
  proposalShorten: "the length limit of a field",
  proposalShortenAlias: "the length limit of a field",
  cloudNotice: "the placeholder is the name of a provider",
  cloudKeyHint: "the placeholder is the name of a provider",
  cloudKeyOther: "the placeholder is the name of a provider",
  cloudModelHint: "the placeholder is the name of a model",
};

/** The keys whose message says a plain word behind a number: `{n} Wörter`, not `{n} {n|…|…}`. */
function plainPlurals(locale: "de" | "en", catalog: Record<string, string>) {
  return (
    Object.entries(catalog)
      // These have a form of their own for one, which the caller picks.
      .filter(([key]) => {
        const one = /One$/.test(key) ? key : `${key.replace(/Many(NoDate)?$/, "")}One`;
        return !(one in catalog);
      })
      .filter(([, message]) =>
        [...message.matchAll(/\{(\w+)\}\s+(\p{L}+)/gu)].some(
          ([, name, word]) => !NO_NUMBER.test(name) && !SAME_FOR_ONE[locale].test(word),
        ),
      )
      .map(([key]) => key)
  );
}

describe("counted things", () => {
  it("are singular for one and plural for none and two, in both languages", () => {
    for (const [key, name, de, en] of COUNTED) {
      for (const [count, expected] of de.entries()) {
        expect(translateUiMessage("de", key, { [name]: count })).toBe(expected);
        expect(translateUiMessage("en", key, { [name]: count })).toBe(en[count]);
      }
    }
  });

  it("no message says a plain plural behind a number that can be one", () => {
    const plain = localePackages.flatMap(({ manifest, catalog }) =>
      plainPlurals(manifest.locale as "de" | "en", catalog),
    );
    // Equal, not only contained: a reason whose message is gone goes too.
    expect([...new Set(plain)].sort()).toEqual(Object.keys(NEVER_ONE).sort());
  });

  it("the scan sees a new noun, and not one that has its two forms", () => {
    expect(plainPlurals("de", { a: "Schon {limit} offene Aufträge." })).toEqual(["a"]);
    expect(plainPlurals("en", { a: "{n} plants" })).toEqual(["a"]);
    expect(plainPlurals("de", { a: "… mit {count} Wörtern voll." })).toEqual(["a"]);
    expect(plainPlurals("de", { aMany: "{n} Entwürfe" })).toEqual(["aMany"]);
    expect(plainPlurals("de", { aMany: "{n} Entwürfe", aOne: "Ein Entwurf" })).toEqual([]);
    expect(plainPlurals("de", { a: "{n} {n|Pflanze|Pflanzen}", b: "{count} Kapitel" })).toEqual([]);
  });

  it("sentences around the number follow it too", () => {
    const say = (locale: "de" | "en", key: MessageKey, params: Record<string, number>) =>
      translateUiMessage(locale, key, params);
    expect(say("de", "errorAssistantTooManyJobs", { limit: 1 })).toBe(
      "Du hast schon 1 offenen Auftrag. Warte, bis er fertig ist.",
    );
    expect(say("en", "errorAssistantTooManyJobs", { limit: 1 })).toBe(
      "You already have 1 open job. Wait until it is finished.",
    );
    expect(say("de", "styleUnfinished", { checked: 0, total: 1 })).toBe(
      "0 von 1 Absatz geprüft. Für ihn kam keine Antwort.",
    );
    expect(say("en", "styleUnfinished", { checked: 0, total: 1 })).toBe(
      "0 of 1 paragraph checked. There was no answer for it.",
    );
  });
});
