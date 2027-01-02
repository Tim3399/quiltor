/** At most `max` characters, up to a whole word where there is one. */
export function shortened(text: string, max: number): string {
  const characters = [...text];
  if (characters.length <= max) return text;
  const head = characters.slice(0, max).join("");
  const word = head.lastIndexOf(" ");
  return (word > max / 2 ? head.slice(0, word) : head).trimEnd();
}
