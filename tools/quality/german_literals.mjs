/**
 * German text in the client's own code (T-299). What a person reads comes from `locales`; a
 * German sentence, label or file name in the logic would reach an English reader as it is.
 *
 * Strings and the pieces of a template are read as text: a word counts next to a colon, a bracket
 * or a hyphen. Everything else, JSX text among it, is read as code, where a word may be a name.
 * Comments are left out. A word stands in the list only when it is no English word and no name in
 * the code. The list cannot know every word; add the ones a finding brings.
 */

/** Function words and the verbs of labels: found with a small and with a capital first letter. */
const COMMON = [
  "aus|bei|bis|dein[a-z]*|der|das|dem|den|durch|ein[a-z]?|eine[mnrs]|für|ihr[a-z]*|kein[a-z]*|mehr",
  "mit|nach|nicht|noch|nur|oder|ohne|seit|sich|sind|und|unter|vom|von|vor|wird|wurde[a-z]*|zum|zur",
  "abbrechen|bearbeiten|heute|gestern|laden|neue[a-z]?|speichern|suchen|weiter",
].join("|");
/** What the product talks about, and the parts of its file names. */
const NOUNS = [
  "Anfang|Aussehen|Bild|Buch[a-z]*|Datei[a-z]*|Dokumente?|Ende|Entwurf|Ereignis|Fehler|Figur",
  "Figuren|Gruppe|Herkunft|Kapitel|Karte|Konflikt|Kopie|Manuskript[a-z]*|Monate?|Normseite|Notiz",
  "Notizen|Orte?|Projekt[a-z]*|Reise|Rettung|Rolle|Seiten?|Sicherung|Sprechweise|Steckbriefe?",
  "Stimme|Strg|Stunden?|Szenen?|Tagen?|Titel|Uhr|Umschalt|Unbenannt|Verlauf|Vorgeschichte|Welt",
  "Welten|Woche|Wort|Wörter|Zeichen|Zeit",
].join("|");

const capitalised = (words) =>
  words.replace(/(^|\|)([a-zäöü])/g, (_match, bar, c) => bar + c.toUpperCase());
const CAPITALISED = `${NOUNS}|${capitalised(COMMON)}`;
const LETTERS = "[äöüÄÖÜß„“]";
// In a file name a noun may follow a hyphen with a small letter: "quiltor-figuren-".
const IN_TEXT = new RegExp(
  `${LETTERS}|(?<![\\p{L}\\p{N}_])(?:${CAPITALISED}|${COMMON}|(?<=[qQ]uiltor-)(?:${NOUNS.toLowerCase()}))(?![\\p{L}\\p{N}_])`,
  "u",
);
// A member (`profile.Rolle`) or a call is a name, and so is a key with a small letter (`den:`).
// In JSX text a noun may follow a hyphen: "EPUB-Datei". One before a bracket is taken for a call.
const IN_CODE = new RegExp(
  `${LETTERS}|(?<![\\w$.])(?:${CAPITALISED})(?![\\w$(])|(?<![\\w$.-])(?:${COMMON})(?![\\w$(:]|\\??:)`,
);

const blank = (text) => text.replace(/[^\n]/g, " ");
/** An escape is no letter before a word: "\u00a0Kapitel". */
const ESCAPE = /\\(?:u\{[^}]*\}|u[\da-fA-F]{4}|x[\da-fA-F]{2}|[\s\S])/y;
function escapeAt(source, at) {
  ESCAPE.lastIndex = at;
  return ESCAPE.exec(source)?.[0] ?? "";
}
const ESCAPES = new RegExp(ESCAPE, "g");
const withoutEscapes = (text) => text.replace(ESCAPES, blank);

/** What stands at `at`: a comment, a string on one line, a regular expression, or nothing. */
function pieceAt(source, at) {
  const comment = /\/\*[\s\S]*?\*\/|(?<=^|\s)\/\/[^\n]*/y;
  const string = /"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/y;
  const regex =
    /(?<=(?:^|[(,=:[!&|?{;]|=>|\breturn)\s*)\/(?![/*])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\[\n])+\//y;
  for (const [kind, pattern] of Object.entries({ comment, string, regex })) {
    pattern.lastIndex = at;
    const found = pattern.exec(source);
    if (found) return { kind, text: found[0] };
  }
  return null;
}

/** The source twice, line for line: only its texts, and only its code. */
function textAndCode(source) {
  let text = "";
  let code = "";
  // The braces open in each template expression around this place; none outside of templates.
  const open = [];
  let inTemplate = false;
  const add = (toText, toCode) => {
    text += toText;
    code += toCode;
  };
  for (let at = 0; at < source.length; ) {
    const char = source[at];
    if (inTemplate) {
      const end = char === "`";
      const expression = source.startsWith("${", at);
      const escaped = escapeAt(source, at);
      const piece = expression ? "${" : escaped || char;
      if (end || expression || escaped) add(blank(piece), blank(piece));
      else add(piece, blank(piece));
      if (end || expression) inTemplate = false;
      if (expression) open.push(0);
      at += piece.length;
      continue;
    }
    const piece = pieceAt(source, at);
    if (piece) {
      const { kind } = piece;
      add(
        kind === "string" ? withoutEscapes(piece.text) : blank(piece.text),
        kind === "regex" ? piece.text : blank(piece.text),
      );
      at += piece.text.length;
      continue;
    }
    if (char === "`") inTemplate = true;
    if (char === "{" && open.length) open[open.length - 1] += 1;
    if (char === "}" && open.length) {
      if (open.at(-1) === 0) {
        open.pop();
        inTemplate = true;
        add(" ", " ");
        at += 1;
        continue;
      }
      open[open.length - 1] -= 1;
    }
    add(blank(char), char === "`" ? " " : char);
    at += 1;
  }
  return { text: text.split("\n"), code: code.split("\n") };
}

/** @returns {{ line: number, text: string }[]} the lines that hold German text */
export function findGermanLiterals(source) {
  const { text, code } = textAndCode(source);
  return source
    .split("\n")
    .map((line, index) => ({ line: index + 1, text: line.trim() }))
    .filter((_, index) => IN_TEXT.test(text[index]) || IN_CODE.test(code[index]));
}

/**
 * Lines that stay, with their reason: `text` is a part of the line, and "" stands for the whole
 * file. An entry nothing matches any more is a failure, so the list cannot outlive its cases.
 */
export function unlistedGermanLiterals(files, allowed) {
  const used = new Set();
  const failures = [];
  for (const { file, source } of files) {
    for (const { line, text } of findGermanLiterals(source)) {
      const entries = allowed.filter((item) => item.file === file && text.includes(item.text));
      for (const entry of entries) used.add(entry);
      if (!entries.length) failures.push(`${file}:${line}: German text outside locales: ${text}`);
    }
  }
  for (const entry of allowed) {
    if (!used.has(entry))
      failures.push(`${entry.file}: the exception for "${entry.text}" matches nothing, remove it`);
  }
  return failures;
}
