/**
 * The nouns for a number in a message: `{n|Wort|Wörter}` is the first for one and the second for
 * every other number passed as `n` (`translate` in packages/client/src/i18n/index.tsx).
 *
 * A slip in it stays on the screen as it stands in the catalog, so the check names each one: a
 * brace that is neither `{n}` nor `{n|one|many}`, and a form whose number the message does not say.
 */
export function pluralFormSlips(message) {
  const slips = [];
  const numbers = new Set([...message.matchAll(/\{(\w+)\}/g)].map((match) => match[1]));
  const forms = /\{(\w+)\|[^{}|]+\|[^{}|]+\}/g;
  for (const [form, name] of message.matchAll(forms))
    if (!numbers.has(name)) slips.push(`${form} counts {${name}}, which the message does not say`);
  const rest = message.replace(forms, "").replace(/\{\w+\}/g, "");
  if (/[{}|]/.test(rest)) slips.push("a brace that is neither {n} nor {n|one|many}");
  return slips;
}
