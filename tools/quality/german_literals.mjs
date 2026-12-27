/**
 * German text in the client's own code (T-299). What a person reads comes from `locales`; a
 * German sentence, label or file name in the logic would reach an English reader as it is.
 *
 * Seen are the lines of a source without their comments, so JSX text counts as well as strings.
 * A word stands in the list only when it is no English word and no name in the code. The list
 * cannot know every word; add the ones a finding brings.
 */

const WORDS = [
  // Function words and the verbs of labels.
  "aus|bei|bis|dein[a-z]*|der|das|dem|den|durch|ein[a-z]?|eine[mnrs]|für|ihr[a-z]*|kein[a-z]*|mehr",
  "mit|nach|nicht|noch|nur|oder|ohne|seit|sich|sind|und|unter|vom|von|vor|wird|wurde[a-z]*|zum|zur",
  "abbrechen|bearbeiten|heute|gestern|laden|neue[a-z]?|speichern|suchen|weiter",
  // What the product talks about, and the parts of its file names.
  "Anfang|Bild|Buch[a-z]*|Datei[a-z]*|Dokumente?|Ende|Entwurf|Ereignis|Fehler|Figur|Figuren|Gruppe",
  "Kapitel|Karte|Konflikt|Kopie|Manuskript[a-z]*|Monate?|Normseite|Notiz|Notizen|Orte?|Projekt[a-z]*",
  "Reise|Rettung|Rolle|Seiten?|Sicherung|Steckbriefe?|Stunden?|Szenen?|Tage?|Titel|Uhr|Unbenannt",
  "Verlauf|Welt|Welten|Woche|Wort|Wörter|Zeichen|Zeit",
].join("|");
const GERMAN = new RegExp(`[äöüÄÖÜß„“]|(?<![\\w$.-])(?:Quiltor-)?(?:${WORDS})(?![\\w$(:]|\\??:)`);

const blank = (text) => text.replace(/[^\n]/g, " ");

/** @returns {{ line: number, text: string }[]} the lines that hold German text */
export function findGermanLiterals(source) {
  const code = source
    .replace(/\/\*[\s\S]*?\*\//g, blank)
    .replace(/(^|\s)\/\/[^\n]*/g, (comment) => blank(comment));
  return code
    .split("\n")
    .map((text, index) => ({ line: index + 1, text: text.trim() }))
    .filter(({ text }) => GERMAN.test(text));
}

/**
 * Lines that stay, with their reason: `text` is a part of the line. An entry nothing matches any
 * more is a failure, so the list cannot outlive its cases.
 */
export function unlistedGermanLiterals(files, allowed) {
  const used = new Set();
  const failures = [];
  for (const { file, source } of files) {
    for (const { line, text } of findGermanLiterals(source)) {
      const entry = allowed.find((item) => item.file === file && text.includes(item.text));
      if (entry) used.add(entry);
      else failures.push(`${file}:${line}: German text outside locales: ${text}`);
    }
  }
  for (const entry of allowed) {
    if (!used.has(entry))
      failures.push(`${entry.file}: the exception for "${entry.text}" matches nothing, remove it`);
  }
  return failures;
}
