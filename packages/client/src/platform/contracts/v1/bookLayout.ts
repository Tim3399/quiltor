import type { BookLayoutSettings } from "../../../modules/manuscript";
import {
  BOOK_LAYOUT_LIMITS,
  BOOK_PAGE_SIDES,
  type BookLayoutNumber,
  leavesTextArea,
  withinBookLayoutLimits,
} from "../../../shared";
import {
  WireContractError,
  wireBoolean,
  wireEnum,
  wireInteger,
  wireNumber,
  wireRecord,
  wireString,
} from "./validation";

export type BookLayoutWireV1 = BookLayoutSettings & Record<string, unknown>;

export function validateBookLayoutV1(value: unknown, path: string): BookLayoutWireV1 {
  const layout = wireRecord(value, path);
  const bool = (key: string) => wireBoolean(layout[key], `${path}.${key}`);
  const text = (key: string) => wireString(layout[key], `${path}.${key}`, { max: 1000 });

  wireInteger(layout.version, `${path}.version`, { min: 1, max: 1 });
  wireEnum(
    layout.preset,
    ["quiltor-novel", "classic-paperback", "a5-manuscript"] as const,
    `${path}.preset`,
  );
  wireEnum(layout.pageFormat, ["6x9", "a5", "5.5x8.5", "custom"] as const, `${path}.pageFormat`);
  for (const [key, limit] of Object.entries(BOOK_LAYOUT_LIMITS)) {
    const check = "whole" in limit ? wireInteger : wireNumber;
    check(layout[key], `${path}.${key}`, limit);
  }
  bool("mirrorMargins");
  wireEnum(
    layout.fontFamily,
    ["eb-garamond", "literata", "source-serif-4", "crimson-pro", "libre-baskerville"] as const,
    `${path}.fontFamily`,
  );
  wireEnum(layout.alignment, ["justify", "left"] as const, `${path}.alignment`);
  bool("hyphenation");
  bool("firstLineIndent");
  wireEnum(layout.chapterStart, ["next-page", "right-page"] as const, `${path}.chapterStart`);
  bool("chapterNumber");
  wireEnum(
    layout.chapterNumberStyle,
    ["number", "padded", "chapter"] as const,
    `${path}.chapterNumberStyle`,
  );
  bool("chapterTitle");
  wireEnum(layout.chapterAlignment, ["left", "center"] as const, `${path}.chapterAlignment`);
  bool("dropCap");
  bool("chapterFirstIndent");
  const sceneSymbol = wireString(layout.sceneSymbol, `${path}.sceneSymbol`, { max: 32 });
  if (sceneSymbol.length > 0 && sceneSymbol.trim().length === 0) {
    throw new WireContractError(`${path}.sceneSymbol`);
  }
  bool("pageNumbers");
  wireEnum(
    layout.pageNumberPosition,
    ["bottom-center", "bottom-outside", "top-outside"] as const,
    `${path}.pageNumberPosition`,
  );
  bool("hideChapterPageNumbers");
  bool("hideTitlePageNumber");
  bool("numberFromFirstChapter");
  for (const key of ["bookTitle", "subtitle", "author", "series", "volume"]) text(key);
  bool("showNovelLabel");
  bool("showVersion");
  bool("showDate");

  for (const side of BOOK_PAGE_SIDES) {
    if (!leavesTextArea(layout as Record<BookLayoutNumber, number>, side)) {
      throw new WireContractError(`${path}.${side.page}`);
    }
  }
  return { ...layout } as BookLayoutWireV1;
}

function cloneJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cloneJsonValue);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [
        key,
        cloneJsonValue(item),
      ]),
    );
  }
  return value;
}

export function cloneBookLayoutV1(
  value: BookLayoutSettings | BookLayoutWireV1 | undefined,
): BookLayoutWireV1 | undefined {
  return value === undefined ? undefined : (cloneJsonValue(value) as BookLayoutWireV1);
}

/**
 * The layout of a document that is about to be sent, or of a kept draft. v3.26.3 and earlier
 * allowed numbers in the fields that the contract refuses: they are brought within its limits
 * here, because the refusal would take the chapters along (T-697).
 */
export function encodeBookLayoutV1(
  value: BookLayoutSettings | undefined,
): BookLayoutWireV1 | undefined {
  const layout = cloneBookLayoutV1(value);
  return layout !== null && typeof layout === "object" ? withinBookLayoutLimits(layout) : layout;
}
