import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { availableLocales, type MessageKey, messageCatalog } from "./catalogs";
import { sentencesIn } from "./filledSentences.testSupport";

const sourceRoot = join(process.cwd(), "packages/client/src");

// These messages are filled outside of `t`, and only with a number or a text of Quiltor's own. A
// name, title or word of the author goes through `t`: `.replace` reads `$&` in it (T-677).
const filledWithoutTheAuthorsWords = [
  "agentTraceSteps",
  "contextNChaptersForced",
  "deleteKind",
  "grammarIssueCount",
  "grammarJavaMissing",
  "importDiagramDescription",
  "installingAssistant",
  "installingAssistantStep",
  "installingAssistantStepPending",
  "nProposals",
  "newChapterTitle",
  "orphanedMentionsRemoved",
  "sourcesIndexed",
  "unitsNoScale",
];
// Fills in the author's words with a function in one pass, for the same reason `t` does.
const filledByAFunction = "SCOPES[item.scope]";
// The command stands in an element of its own, so the text around it is split at the placeholder.
const splitAtItsPlaceholder = "restartServerHint";
// Both take the same variable, whose names this test cannot read.
const filledFromAVariable = ["draftListItem", "draftListItemUnknownWorld"];

const files = readdirSync(sourceRoot, { recursive: true, encoding: "utf8" })
  .filter((file) => /\.tsx?$/.test(file) && !/\.(test|testSupport|story)\.tsx?$/.test(file))
  .map((file) => ({ file, ...sentencesIn(file, readFileSync(join(sourceRoot, file), "utf8")) }));

const unique = (values: string[]) => [...new Set(values)].sort();

function placeholders(locale: string, keys: string[]) {
  const messages = keys.map((key) => messageCatalog(locale)[key as MessageKey]);
  return unique(messages.flatMap((text) => [...text.matchAll(/\{(\w+)\}/g)].map((hit) => hit[1])));
}

it("reads the parameters and the own replacements of a sentence out of the source", () => {
  const source = `
    t("a", { name, "title": x.y });
    t(one ? "b" : "c", { n: 1 });
    t("d", params);
    t(KEYS[kind], { n: 1 });
    translateUiMessage(locale, "e");
    t("f").replace("{from}", from).replaceAll("{to}", to);
    other("g").replace("{n}", n);
  `;
  expect(sentencesIn("example.ts", source)).toEqual({
    sentences: [
      { keys: ["a"], names: ["name", "title"] },
      { keys: ["b", "c"], names: ["n"] },
      { keys: ["d"], names: undefined },
      { keys: ["e"], names: [] },
      { keys: ["f"], names: [] },
    ],
    replaced: ['"f"', '"f"'],
  });
});

it("passes every sentence exactly the placeholders of both catalogs", () => {
  const filledElsewhere = new Set([...filledWithoutTheAuthorsWords, splitAtItsPlaceholder]);
  const sentences = files.flatMap(({ file, sentences }) =>
    sentences.map((sentence) => ({ file, ...sentence })),
  );
  expect(sentences.length).toBeGreaterThan(1000);

  const wrong = sentences.flatMap(({ file, keys, names }) =>
    names && !keys.every((key) => filledElsewhere.has(key))
      ? availableLocales
          .map(({ locale }) => ({
            file,
            keys,
            locale,
            expected: placeholders(locale, keys),
            names,
          }))
          .filter(({ expected }) => expected.join() !== unique(names).join())
      : [],
  );
  expect(wrong).toEqual([]);

  const unread = sentences.filter(({ names }) => !names).flatMap(({ keys }) => keys);
  expect(unique(unread)).toEqual(filledFromAVariable);
});

it("fills no name or text of the author into a sentence with a replace of its own", () => {
  const replaced = unique(files.flatMap((file) => file.replaced));
  const allowed = [...filledWithoutTheAuthorsWords.map((key) => `"${key}"`), filledByAFunction];
  expect(replaced).toEqual(unique(allowed));
});
