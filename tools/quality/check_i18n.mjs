import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative } from "node:path";
import { unlistedGermanLiterals } from "./german_literals.mjs";
import { findDeadKeys, readSearchedCode } from "./locale_dead_keys.mjs";
import { analyzeLocaleRegistry, closeLocaleRegistryParser } from "./locale_registry.mjs";
import { pluralFormSlips } from "./plural_forms.mjs";
import { findForbiddenSpellings, stringsInSource } from "./term_spelling.mjs";

const root = process.cwd();
const sourceRoot = join(root, "packages", "client", "src");
const localeRoot = join(root, "locales");
const baseLocale = "de";
const failures = [];

const ignored = new Set([
  "node_modules",
  "dist",
  "test-results",
  "playwright-report",
  ".git",
  ".venv-desktop",
  "build",
]);

const allowedLiteralText = new Set([
  "Aa",
  "Esc",
  "JSON",
  "Tab",
  "⌘ F",
  "⌘ K",
  "python apps/web/server.py",
]);
// German text that is no interface text of the client. `text` "" stands for the whole file.
const allowedGerman = [
  // The characters an author inserts into a German manuscript.
  { file: "modules/manuscript/FocusPanels.tsx", text: "manuscript.activeSymbols" },
  { file: "modules/manuscript/WritingInsertPanel.tsx", text: "„" },
  { file: "modules/manuscript/WritingInsertPanel.tsx", text: "“" },
  // Letters that make the browser load the glyphs of a German book.
  { file: "modules/manuscript/bookFonts.ts", text: "Buch ÄÖÜäöüß" },
  // The rules by which the sentences and syllables of a German manuscript are counted.
  { file: "modules/manuscript/readability.ts", text: "(?:Der|Die|Das|" },
  { file: "modules/manuscript/readability.ts", text: "const SENTENCE_END = " },
  { file: "modules/manuscript/readability.ts", text: "const VOWELS = " },
  // The captions old worlds carry as data, German and English.
  { file: "modules/story-world/figures/figureLabel.ts", text: "new Set([" },
  // The field names the server writes for old profiles (domain/story_world/profile.py).
  { file: "shared/profileNormalization.ts", text: "Rolle in der Geschichte" },
  { file: "shared/profileNormalization.ts", text: 'aussehen: "Aussehen"' },
  { file: "shared/profileNormalization.ts", text: "Herkunft & Vorgeschichte" },
  { file: "shared/profileNormalization.ts", text: "Stimme & Sprechweise" },
  // The file names in the contract of the export; http/documents.ts turns them into the names
  // the author gets.
  ...["platform/application/documents.ts", "platform/http/documents.ts"].flatMap((file) => [
    { file, text: '"Quiltor-Manuskript.docx"' },
    { file, text: '"Quiltor-Normseite.docx"' },
    { file, text: '"Quiltor-Manuskript.epub"' },
  ]),
  // Scenes of the design gallery, not of the product.
  { file: "modules/story-world/StoryNodeFavouritesScene.tsx", text: "" },
  { file: "modules/manuscript/WritingStyleScene.tsx", text: "" },
  { file: "modules/story-world/timeline/TimelineFormScene.tsx", text: "" },
];

const humanText = /[A-Za-zÄÖÜäöüß]/;
const attr = /\b(?:aria-label|title|placeholder)=["']([^"'{}]*)["']/g;
const jsxText = />([^<>{}\n]{2,})<\/[A-Za-z]/g;

function scanVisibleText(file, text) {
  text.split("\n").forEach((line, index) => {
    for (const match of line.matchAll(attr)) {
      const content = match[1].trim();
      if (content && !allowedLiteralText.has(content)) {
        failures.push(`${file}:${index + 1}: hard-coded attribute "${content}"`);
      }
    }
    for (const match of line.matchAll(jsxText)) {
      const content = match[1].trim();
      if (humanText.test(content) && !allowedLiteralText.has(content)) {
        failures.push(`${file}:${index + 1}: hard-coded text "${content}"`);
      }
    }
  });
}

// Spelling of German text (tools/quality/term_spelling.mjs): `strings` come from one file.
function scanSpelling(file, strings) {
  for (const { text, line } of strings) {
    for (const hit of findForbiddenSpellings(text)) {
      failures.push(`${file}:${line}: spelling "${hit.found}" -> use "${hit.use}"`);
    }
  }
}

const clientSources = [];

function visitSource(path) {
  if (ignored.has(path.split(/[/\\]/).at(-1))) return;
  if (statSync(path).isDirectory()) {
    for (const name of readdirSync(path)) visitSource(join(path, name));
    return;
  }
  const isCode = extname(path) === ".tsx" || extname(path) === ".ts";
  if (!isCode || /\.(?:test|story)\.tsx?$/.test(path) || path.includes(join("design", "testing")))
    return;
  const source = readFileSync(path, "utf8");
  scanSpelling(relative(root, path), stringsInSource(source));
  if (extname(path) === ".tsx") scanVisibleText(relative(root, path), source);
  if (
    !/(?:testSupport|TestSupport)\.tsx?$/.test(path) &&
    !/[/\\](?:test|__audit__)[/\\]/.test(path)
  )
    clientSources.push({ file: relative(sourceRoot, path).replaceAll("\\", "/"), source });
}

// Every string literal in the German catalog, not only `key: "value"` pairs.
function scanCatalogSpelling(directory) {
  for (const name of readdirSync(directory).filter((n) => n.endsWith(".ts") && n !== "index.ts")) {
    const path = join(directory, name);
    scanSpelling(relative(root, path), stringsInSource(readFileSync(path, "utf8")));
  }
}

function catalog(directory) {
  const messages = new Map();
  const files = readdirSync(directory)
    .filter((name) => name.endsWith(".ts") && name !== "index.ts")
    .sort();

  for (const name of files) {
    const path = join(directory, name);
    const source = readFileSync(path, "utf8");
    const property = /^\s*([A-Za-z_$][\w$]*)\s*:\s*("(?:\\.|[^"\\])*")\s*,?\s*$/gm;
    for (const match of source.matchAll(property)) {
      const key = match[1];
      const value = JSON.parse(match[2]);
      if (messages.has(key)) failures.push(`${relative(root, path)}: duplicate key ${key}`);
      messages.set(key, value);
    }
  }
  return { files, messages };
}

function placeholders(value) {
  return [...value.matchAll(/\{([A-Za-z][A-Za-z0-9]*)\}/g)].map((match) => match[1]).sort();
}

function validateManifest(locale, directory) {
  const path = join(directory, "manifest.json");
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    failures.push(`${relative(root, path)}: missing or invalid manifest (${error.message})`);
    return;
  }
  if (manifest.locale !== locale)
    failures.push(`${relative(root, path)}: locale must be "${locale}"`);
  if (typeof manifest.name !== "string" || !manifest.name.trim()) {
    failures.push(`${relative(root, path)}: name must be a non-empty native language name`);
  }
  if (manifest.direction !== "ltr" && manifest.direction !== "rtl") {
    failures.push(`${relative(root, path)}: direction must be "ltr" or "rtl"`);
  }
  try {
    if (Intl.getCanonicalLocales(locale)[0] !== locale) {
      failures.push(`${relative(root, path)}: use the canonical BCP 47 locale tag`);
    }
  } catch {
    failures.push(`${relative(root, path)}: ${locale} is not a valid BCP 47 locale tag`);
  }
}

visitSource(sourceRoot);
failures.push(...unlistedGermanLiterals(clientSources, allowedGerman));
scanCatalogSpelling(join(localeRoot, baseLocale));

const locales = readdirSync(localeRoot)
  .filter((name) => statSync(join(localeRoot, name)).isDirectory())
  .sort();
if (!locales.includes(baseLocale)) failures.push(`locales/${baseLocale}: missing base locale`);
const registryPath = join(localeRoot, "index.ts");
const registrySource = existsSync(registryPath) ? readFileSync(registryPath, "utf8") : "";
if (!registrySource) failures.push("locales/index.ts: missing explicit locale package registry");
if (registrySource) {
  const registry = analyzeLocaleRegistry({
    file: registryPath,
    source: registrySource,
    expectedLocales: locales,
  });
  failures.push(...registry.violations.map((failure) => `locales/index.ts: ${failure}`));
}
closeLocaleRegistryParser();

const catalogs = new Map();
for (const locale of locales) {
  const directory = join(localeRoot, locale);
  validateManifest(locale, directory);
  if (!readdirSync(directory).includes("index.ts")) {
    failures.push(`locales/${locale}/index.ts: missing catalog entrypoint`);
  }
  catalogs.set(locale, catalog(directory));
}

for (const [locale, { messages }] of catalogs)
  for (const [key, message] of messages)
    for (const slip of pluralFormSlips(message))
      failures.push(`locales/${locale}: ${key}: ${slip}`);

const base = catalogs.get(baseLocale);
if (base) {
  const dead = findDeadKeys(base.messages.keys(), readSearchedCode(root));
  if (dead.length)
    failures.push(
      `locales/${baseLocale}: unused keys ${dead.join(", ")} (delete them from every locale)`,
    );
  for (const [locale, candidate] of catalogs) {
    if (locale === baseLocale) continue;
    const missingFiles = base.files.filter((name) => !candidate.files.includes(name));
    const extraFiles = candidate.files.filter((name) => !base.files.includes(name));
    const missingKeys = [...base.messages.keys()].filter((key) => !candidate.messages.has(key));
    const extraKeys = [...candidate.messages.keys()].filter((key) => !base.messages.has(key));
    if (missingFiles.length)
      failures.push(`locales/${locale}: missing files ${missingFiles.join(", ")}`);
    if (extraFiles.length)
      failures.push(`locales/${locale}: unexpected files ${extraFiles.join(", ")}`);
    if (missingKeys.length)
      failures.push(`locales/${locale}: missing keys ${missingKeys.join(", ")}`);
    if (extraKeys.length)
      failures.push(`locales/${locale}: unexpected keys ${extraKeys.join(", ")}`);
    for (const [key, baseMessage] of base.messages) {
      const translated = candidate.messages.get(key);
      if (translated === undefined) continue;
      const expected = placeholders(baseMessage);
      const actual = placeholders(translated);
      if (expected.join("\0") !== actual.join("\0")) {
        failures.push(
          `locales/${locale}: ${key} placeholders must be {${expected.join("}, {")}}, got {${actual.join("}, {")}}`,
        );
      }
    }
  }
}

if (failures.length) {
  console.error(`i18n check failed (${failures.length}):\n${failures.join("\n")}`);
  process.exitCode = 1;
} else {
  console.log(
    `UI catalogs are complete: ${locales.join(", ")} (${base?.messages.size ?? 0} messages each).`,
  );
  console.log("No hard-coded visible UI text found.");
}
