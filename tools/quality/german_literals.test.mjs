import assert from "node:assert/strict";
import { test } from "node:test";
import { findGermanLiterals, unlistedGermanLiterals } from "./german_literals.mjs";

const found = (source) => findGermanLiterals(source).map(({ line }) => line);

test("German strings, file names and JSX text are found", () => {
  for (const line of [
    'const name = "Quiltor-Entwurf.txt";',
    "save(`Quiltor-Manuskript-$" + "{date}.md`);",
    'const label = "Schließen";',
    'const label = "Neue Figur";',
    "return `$" + "{count} Kapitel`;",
    "        Noch nicht gespeichert",
    'const quote = "„" + title;',
  ])
    assert.deepEqual(found(line), [1], line);
});

test("English text, names in the code and comments are left alone", () => {
  for (const line of [
    'const name = "Draft.txt"; // früher "Entwurf"',
    "/* Kapitel\n * im Bogen */ const a = 1;",
    '  ort: new Set(["Place"]),',
    "profile.rolle = undefined;",
    'const url = "https://example.org/a";',
  ])
    assert.deepEqual(found(line), [], line);
});

test("an exception holds for its file and text only, and is reported once it matches nothing", () => {
  const files = [{ file: "a.ts", source: 'const a = "Ort";\nconst b = "Datei";' }];
  assert.deepEqual(unlistedGermanLiterals(files, [{ file: "a.ts", text: "Ort" }]), [
    'a.ts:2: German text outside locales: const b = "Datei";',
  ]);
  assert.deepEqual(unlistedGermanLiterals(files, [{ file: "a.ts", text: "" }]), []);
  assert.deepEqual(unlistedGermanLiterals([], [{ file: "a.ts", text: "Ort" }]), [
    'a.ts: the exception for "Ort" matches nothing, remove it',
  ]);
});
