import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { findGermanLiterals, unlistedGermanLiterals } from "./german_literals.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
// "#{" stands for the start of an expression in a template.
const found = (source) => findGermanLiterals(source.replaceAll("#{", "${")).map(({ line }) => line);

test("German strings, file names and JSX text are found", () => {
  for (const line of [
    'const label = "Schließen";',
    'const label = "Neue Figur";',
    "return `#{count} Kapitel`;",
    "        Noch nicht gespeichert",
    "<b>Datei</b>",
    'const quote = "„" + title;',
    // A label before a colon or a bracket.
    "return `Ort: #{name}`;",
    "throw new Error(`Fehler: #{reason}`);",
    'const label = "Datei(en)";',
    "<p>Ort: {name}</p>",
    // Verbs and function words with the capital of a label.
    'const label = "Abbrechen";',
    'const label = "Speichern";',
    'const label = "Bearbeiten";',
    'const label = "Weiter";',
    'const label = "Keine Treffer";',
    "<Button>Abbrechen</Button>",
    // Text after an address, in a nested template and behind a regular expression with a quote.
    'const a = "https://x.test"; const b = "Datei";',
    "return `#{open ? `#{count} Orte` : count}`;",
    'const a = text.replace(/["`]/g, ""); const b = "Datei(en)";',
    "return `#{call({ count })} Datei(en)`;",
    "<p>https://x.test Datei</p>",
    // After an escape, and after a hyphen in JSX text on a line of its own.
    'const label = "\\nKapitel fehlen";',
    'const label = "#{count}\\u00a0Kapitel";',
    'const label = "\\xa0Kapitel\\u{a0}";',
    "return `#{count}\\u00a0Kapitel`;",
    "        EPUB-Datei importieren",
  ])
    assert.deepEqual(found(line), [1], line);
});

test("each file name that moved to the locales is found when it comes back", () => {
  for (const name of [
    '"Quiltor-Entwurf.txt"',
    '"Quiltor-Entwurf.json"',
    "`Quiltor-Manuskript-#{date}.md`",
    '"Quiltor-Projekt.quiltor"',
    '"Quiltor-Manuskript-Rettung.txt"',
    '"Quiltor-Dokumente-Rettung.json"',
    '"Quiltor-Konflikt-Rettung.json"',
    "`quiltor-figuren-#{date}.json`",
    "`Quiltor-Steckbriefe-#{date}.md`",
    "`Quiltor-Buchfassung-#{date}.pdf`",
    "`#{firstSegment}-Datei#{suffix}`",
  ])
    assert.deepEqual(found(`const name = ${name};`), [1], name);
});

test("English text, names in the code and comments are left alone", () => {
  for (const line of [
    'const name = "Draft.txt"; // früher "Entwurf"',
    "/* Kapitel\n * im Bogen */ const a = 1;",
    'const url = "https://example.org/a";',
    "profile.Rolle = undefined;",
    "const row = Karte(entry);",
    "const a = { den: 1 };",
    "type X = { den?: string };",
    'import { Tag } from "lucide-react";',
    'const label = "Tag";',
    "const Tag = as ?? fallback;",
    // A quote in a regular expression after an arrow opens no template.
    'const quoted = (s) => /`/.test(s);\n// says "Kapitel" in German\nconst a = 1;',
  ])
    assert.deepEqual(found(line), [], line);
});

test("a line is named by its number and its text", () => {
  assert.deepEqual(findGermanLiterals("const a = `\n  Ort\n`;\n\n  // Ort\n  f('Orte');"), [
    { line: 2, text: "Ort" },
    { line: 6, text: "f('Orte');" },
  ]);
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
  const other = { file: "b.ts", source: 'const a = "Ort";' };
  assert.deepEqual(unlistedGermanLiterals([...files, other], [{ file: "a.ts", text: "" }]), [
    'b.ts:1: German text outside locales: const a = "Ort";',
  ]);
});

test("two exceptions for one line are both in use", () => {
  const files = [{ file: "a.ts", source: 'type A = "Ort" | "Datei";' }];
  const allowed = ["Ort", "Datei"].map((text) => ({ file: "a.ts", text }));
  assert.deepEqual(unlistedGermanLiterals(files, allowed), []);
});

test("check_i18n reads the client's code for German and takes the names of the contract only", () => {
  const root = mkdtempSync(join(tmpdir(), "quiltor-i18n-"));
  try {
    cpSync(join(ROOT, "locales"), join(root, "locales"), { recursive: true });
    const http = join(root, "packages", "client", "src", "platform", "http");
    for (const folder of [http, join(root, "apps"), join(root, "src")])
      mkdirSync(folder, { recursive: true });
    writeFileSync(
      join(http, "documents.ts"),
      'const contract = "Quiltor-Manuskript.docx";\nconst name = "Quiltor-Buchfassung-1.pdf";\n',
    );
    const run = spawnSync(process.execPath, [join(ROOT, "tools", "quality", "check_i18n.mjs")], {
      cwd: root,
      encoding: "utf8",
    });
    assert.equal(run.status, 1, run.stderr);
    assert.deepEqual(
      run.stderr.split("\n").filter((line) => line.includes("German text outside locales")),
      [
        'platform/http/documents.ts:2: German text outside locales: const name = "Quiltor-Buchfassung-1.pdf";',
      ],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
