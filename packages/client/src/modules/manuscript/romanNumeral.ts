const NUMERALS = [
  [1000, "M"],
  [900, "CM"],
  [500, "D"],
  [400, "CD"],
  [100, "C"],
  [90, "XC"],
  [50, "L"],
  [40, "XL"],
  [10, "X"],
  [9, "IX"],
  [5, "V"],
  [4, "IV"],
  [1, "I"],
] as const;

// Typical serif advance widths, in hundredths of an em.
const ADVANCE: Record<string, number> = { I: 37, V: 71, X: 71, L: 62, C: 70, D: 76, M: 90 };
const advance = (text: string) =>
  [...text].reduce((sum, character) => sum + (ADVANCE[character] ?? 56), 0);

/** The numeral among 1 to `count` that needs the most room in a column. */
export function widestRomanNumeral(count: number): string {
  let widest = "";
  for (let value = 1; value <= count; value += 1) {
    const numeral = romanNumeral(value);
    if (advance(numeral) > advance(widest)) widest = numeral;
  }
  return widest;
}

/**
 * A chapter number as a reader of a printed book would see it.
 *
 * Beyond the range a novel plausibly reaches, the arabic number is the honest answer --
 * "MMMCMXCIX" tells nobody anything.
 */
export function romanNumeral(value: number): string {
  if (!Number.isInteger(value) || value < 1 || value > 399) return String(value);
  let rest = value;
  let out = "";
  for (const [amount, numeral] of NUMERALS) {
    while (rest >= amount) {
      out += numeral;
      rest -= amount;
    }
  }
  return out;
}
