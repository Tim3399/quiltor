/** Whether `offset` does not fall between the two halves of a surrogate pair. */
export function isUtf16Boundary(text: string, offset: number): boolean {
  if (offset <= 0 || offset >= text.length) return true;
  const before = text.charCodeAt(offset - 1);
  const after = text.charCodeAt(offset);
  return !(before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff);
}

/** Whether these offsets, in UTF-16 code units, span some of the text and split no surrogate pair. */
export function isUtf16Range(value: string, from: number, to: number): boolean {
  return (
    from < to && to <= value.length && isUtf16Boundary(value, from) && isUtf16Boundary(value, to)
  );
}
