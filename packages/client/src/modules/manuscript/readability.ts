/**
 * How easily a text reads, by Amstad's German form of the Flesch value:
 * 180 − words per sentence − 58.5 × syllables per word. It is orientation while revising, not a
 * measurement: sentences and syllables are counted by simple rules.
 *
 * German only: a book has no other language (`Manuscript.language`).
 */

/** Fewer words than this say nothing about how a passage reads. */
export const FEWEST_WORDS = 10;

export type ReadabilityStep = "easy" | "medium" | "hard";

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
// "am 3. Mai": one or two digits with a full stop are a place in a row.
const ORDINAL = /(?<![\p{L}\p{N}.,])(\d{1,2})\.(?=\s+\p{L})/gu;
// An end mark, what closes a quotation, then the end or a word that does not go on in lower case.
const SENTENCE_END = /[.!?…]+["'»«“”‘’)\]]*(?=\s*$|\s+(?![\s"'»«„“”‚‘([–—-]*\p{Ll}))/gu;
const WORD = /[\p{L}\p{N}]+(?:[-'’.,][\p{L}\p{N}]+)*/gu;
const VOWELS = /aa|ee|oo|au|äu|eu|ei|ai|ie|ey|ay|[aeiouäöüyéèê]/g;

function syllablesOf(word: string): number {
  // A number is read by its digits, roughly one syllable each.
  const digits = word.match(/\d/g)?.length ?? 0;
  const letters = word.toLowerCase().replace(/qu/g, "q");
  return Math.max(1, digits + (letters.match(VOWELS)?.length ?? 0));
}

/** What one paragraph holds. A paragraph without words holds no sentence either. */
export function countParagraph(paragraph: string): TextCounts {
  const words = paragraph.match(WORD) ?? [];
  if (words.length === 0) return { sentences: 0, words: 0, syllables: 0 };
  const plain = paragraph
    .replace(ORDINAL, "$1")
    .replace(ABBREVIATION, (short) => short.slice(0, -1));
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

/** Enough for a long chapter many times over; then it starts anew. */
const KEPT_PARAGRAPHS = 20_000;

/**
 * Reads paragraphs and chapters and keeps what it counted: after a key press only the paragraph
 * that changed is counted again.
 */
export function createReadability(count: (paragraph: string) => TextCounts = countParagraph) {
  const kept = new Map<string, TextCounts>();
  const countsOf = (paragraph: string) => {
    let counts = kept.get(paragraph);
    if (!counts) {
      if (kept.size >= KEPT_PARAGRAPHS) kept.clear();
      counts = count(paragraph);
      kept.set(paragraph, counts);
    }
    return counts;
  };
  return {
    paragraph: (text: string) => rate(countsOf(text)),
    chapter(body: string) {
      const all = { sentences: 0, words: 0, syllables: 0 };
      for (const paragraph of body.split("\n")) {
        const counts = countsOf(paragraph);
        all.sentences += counts.sentences;
        all.words += counts.words;
        all.syllables += counts.syllables;
      }
      return rate(all);
    },
  };
}

/** The one the editor and the chapter details share. */
export const readability = createReadability();
