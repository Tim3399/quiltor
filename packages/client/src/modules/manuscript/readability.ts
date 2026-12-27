/**
 * How easily a text reads, by Amstad's German form of the Flesch value:
 * 180 − words per sentence − 58.5 × syllables per word. It is orientation while revising, not a
 * measurement: sentences and syllables are counted by simple rules.
 *
 * German only: a book has no other language (`Manuscript.language`).
 */

/** Fewer words than this say nothing about how a passage reads. */
const FEWEST_WORDS = 10;

export type ReadabilityStep = "easy" | "medium" | "hard";

/** The words for each step, as keys of the catalogue. */
export const READABILITY_WORDS = {
  easy: "readabilityEasy",
  medium: "readabilityMedium",
  hard: "readabilityHard",
} as const satisfies Record<ReadabilityStep, string>;

export interface TextCounts {
  sentences: number;
  words: number;
  syllables: number;
}

export interface Readability {
  /** A whole number from 0 (hard) to 100 (easy). */
  value: number;
  step: ReadabilityStep;
}

// Written with a full stop that ends no sentence.
const ABBREVIATION =
  /(?<![\p{L}\p{N}])(?:Dr|Prof|Hr|Fr|Nr|St|Mr|Mrs|bzw|ca|usw|etc|vgl|ggf|evtl|inkl|sog|\p{L})\.(?!$)/giu;
// A word that opens a sentence far more often than it follows a number or "usw.".
const OPENER =
  "(?!\\s+(?:Der|Die|Das|Er|Sie|Es|Ich|Wir|Und|Aber|Dann|Doch|Da|Nun|Ein|Eine|In|Im|Als)(?![\\p{L}]))";
const CAN_END = /^(?:usw|etc)\./i;
const STARTS_NO_OPENER = new RegExp(`^${OPENER}`, "u");
// "am 3. Mai": one or two digits with a full stop are a place in a row.
const ORDINAL = new RegExp(`(?<![\\p{L}\\p{N}.,])(\\d{1,2})\\.${OPENER}(?=\\s+\\p{L})`, "gu");
// An end mark, what closes a quotation, then the end or a word that does not go on in lower case.
const SENTENCE_END = /[.!?…]+["'»«“”‘’›‹)\]]*(?=\s*$|\s+(?![\s"'»«„“”‚‘›‹([–—-]*\p{Ll}))/gu;
const WORD = /[\p{L}\p{N}]+(?:[-'’.,][\p{L}\p{N}]+)*/gu;
const VOWELS = /aa|ee|oo|au|äu|eu|ei|ai|ie|ey|ay|[aeiouäöüyéèê]/g;

function syllablesOf(word: string): number {
  // A number is read by its digits, roughly one syllable each.
  const digits = word.match(/\d/g)?.length ?? 0;
  const letters = word.toLowerCase().replace(/qu/g, "q");
  return Math.max(1, digits + (letters.match(VOWELS)?.length ?? 0));
}

/** What one paragraph holds. A paragraph without words holds no sentence either. */
export function countParagraph(text: string): TextCounts {
  // A decomposed umlaut, as text from a PDF may carry it, would split its word.
  const paragraph = text.normalize("NFC");
  const words = paragraph.match(WORD) ?? [];
  if (words.length === 0) return { sentences: 0, words: 0, syllables: 0 };
  const plain = paragraph
    .replace(ORDINAL, "$1")
    .replace(ABBREVIATION, (short, at: number, all: string) =>
      // "usw." before a word that opens a sentence has ended one.
      CAN_END.test(short) && !STARTS_NO_OPENER.test(all.slice(at + short.length))
        ? short
        : short.slice(0, -1),
    );
  const parts = plain.split(SENTENCE_END).filter((part) => part.match(WORD));
  return {
    sentences: Math.max(1, parts.length),
    words: words.length,
    syllables: words.reduce((sum, word) => sum + syllablesOf(word), 0),
  };
}

export function rate({ sentences, words, syllables }: TextCounts): Readability | undefined {
  if (words < FEWEST_WORDS) return undefined;
  const flesch = 180 - words / sentences - 58.5 * (syllables / words);
  const value = Math.round(Math.min(100, Math.max(0, flesch)));
  return { value, step: value >= 60 ? "easy" : value >= 40 ? "medium" : "hard" };
}

/** How one paragraph reads; `undefined` when it is too short to say. */
export const readParagraph = (text: string) => rate(countParagraph(text));

/**
 * Reads a chapter as a whole, short paragraphs included, and keeps the counts of its paragraphs
 * until the next read, so after a key press only the changed one is counted again. Nothing of
 * earlier texts stays.
 */
export function createChapterReadability(
  count: (paragraph: string) => TextCounts = countParagraph,
) {
  let kept = new Map<string, TextCounts>();
  return (body: string) => {
    const next = new Map<string, TextCounts>();
    const all = { sentences: 0, words: 0, syllables: 0 };
    for (const text of body.split("\n")) {
      const counts = next.get(text) ?? kept.get(text) ?? count(text);
      next.set(text, counts);
      all.sentences += counts.sentences;
      all.words += counts.words;
      all.syllables += counts.syllables;
    }
    kept = next;
    return rate(all);
  };
}

export const chapterReadability = createChapterReadability();
