declare module "hyphen/de-1996" {
  const german: {
    /** Puts U+00AD at the break places, at least two letters from each end of a word. */
    hyphenateSync(text: string): string;
  };
  export default german;
}
