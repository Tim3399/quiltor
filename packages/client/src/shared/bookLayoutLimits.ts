/**
 * What the contract accepts for every number of the book layout
 * (contracts/application-api/manuscript/v1.schema.json). The fields, the wire check and the
 * reading of a layout all take the limits from here: a field that allowed more would give the
 * manuscript a value it cannot be saved with (T-697).
 */
export const BOOK_LAYOUT_LIMITS = {
  pageWidthMm: { min: 80, max: 500 },
  pageHeightMm: { min: 80, max: 500 },
  marginInnerMm: { min: 0, max: 100 },
  marginOuterMm: { min: 0, max: 100 },
  marginTopMm: { min: 0, max: 100 },
  marginBottomMm: { min: 0, max: 100 },
  gutterMm: { min: 0, max: 50 },
  fontSizePt: { min: 6, max: 36 },
  lineHeight: { min: 0.8, max: 3 },
  firstLineIndentEm: { min: 0, max: 10 },
  paragraphSpacingEm: { min: 0, max: 10 },
  widows: { min: 1, max: 5, whole: true },
  orphans: { min: 1, max: 5, whole: true },
  chapterTopMm: { min: 0, max: 150 },
  chapterTitleSizePt: { min: 6, max: 72 },
  sceneSpaceBeforeMm: { min: 0, max: 100 },
  sceneSpaceAfterMm: { min: 0, max: 100 },
} as const satisfies Record<string, { min: number; max: number; whole?: true }>;

export type BookLayoutNumber = keyof typeof BOOK_LAYOUT_LIMITS;

/** What the margins have to leave of the page for the text, across and down. */
const MIN_TEXT_AREA_MM = 30;

/** The sides of a page: its length, and what is taken off it. The contract subtracts in this order. */
export const BOOK_PAGE_SIDES = [
  { page: "pageWidthMm", taken: ["marginInnerMm", "marginOuterMm", "gutterMm"] },
  { page: "pageHeightMm", taken: ["marginTopMm", "marginBottomMm"] },
] as const satisfies readonly { page: BookLayoutNumber; taken: readonly BookLayoutNumber[] }[];

export function leavesTextArea(
  layout: Readonly<Record<BookLayoutNumber, number>>,
  { page, taken }: (typeof BOOK_PAGE_SIDES)[number],
): boolean {
  let left = layout[page];
  for (const key of taken) left -= layout[key];
  return left >= MIN_TEXT_AREA_MM;
}

/**
 * The layout with every number brought to the nearest one the contract accepts. The very same
 * object where nothing is outside; what is no number at all is left for the wire check.
 */
export function withinBookLayoutLimits<T extends Record<string, unknown>>(layout: T): T {
  const next: Record<string, unknown> = { ...layout };
  for (const [key, limit] of Object.entries(BOOK_LAYOUT_LIMITS)) {
    const value = layout[key];
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    const near = Math.min(limit.max, Math.max(limit.min, value));
    next[key] = "whole" in limit ? Math.round(near) : near;
  }
  for (const side of BOOK_PAGE_SIDES) {
    const numbers = next as Record<BookLayoutNumber, number>;
    if (![side.page, ...side.taken].every((key) => Number.isFinite(numbers[key]))) continue;
    if (leavesTextArea(numbers, side)) continue;
    // Whole tenths, rounded down: the shares may not add up to more than there is.
    const total = side.taken.reduce((sum, key) => sum + numbers[key], 0);
    const share = (numbers[side.page] - MIN_TEXT_AREA_MM) / total;
    for (const key of side.taken) numbers[key] = Math.floor(numbers[key] * share * 10) / 10;
    // Tenths have no exact binary value: 80 - 10.2 - 20.1 - 19.7 comes out just under 30, here
    // and on the server. One more tenth off the largest settles it.
    while (!leavesTextArea(numbers, side)) {
      const largest = side.taken.reduce((a, b) => (numbers[b] > numbers[a] ? b : a));
      numbers[largest] = Math.round(numbers[largest] * 10 - 1) / 10;
    }
  }
  return Object.keys(next).some((key) => next[key] !== layout[key]) ? (next as T) : layout;
}
