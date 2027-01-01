import assert from "node:assert/strict";
import test from "node:test";
import { pluralFormSlips } from "./plural_forms.mjs";

const UNREADABLE = "a brace that is neither {n} nor {n|one|many}";

test("a message with a number and its nouns is right", () => {
  for (const message of [
    "Ohne Zahl",
    "{n} {n|Wort|Wörter}",
    "{n} {n|offener Auftrag|offene Aufträge}. Warte, bis {n|er|einer} fertig ist.",
    "{chapters} Kapitel, {proposals} {proposals|Vorschlag|Vorschläge}",
  ])
    assert.deepEqual(pluralFormSlips(message), [], message);
});

test("a form that counts a number the message does not say is a slip", () => {
  assert.deepEqual(pluralFormSlips("{n} {m|Wort|Wörter}"), [
    "{m|Wort|Wörter} counts {m}, which the message does not say",
  ]);
});

test("a form that is not made of a name and two words is a slip", () => {
  for (const message of [
    "{n} {n|Wort}",
    "{n} {n|Wort|}",
    "{n} {n||Wörter}",
    "{n} {n|Wort|Wörter|Worte}",
    "{n} {n|Wort|Wörter",
    "{n} n|Wort|Wörter}",
    "{n} {n |Wort|Wörter}",
  ])
    assert.deepEqual(pluralFormSlips(message), [UNREADABLE], message);
});
