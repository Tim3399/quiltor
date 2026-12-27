import { EditorState } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { readabilityBars, setReadabilityBars } from "./editorDecorations";

const labels = { easy: "leicht", medium: "mittel", hard: "schwer" };
const paragraphs = [
  "",
  "Kurz.",
  "Der alte Hund läuft heute sehr langsam durch den Wald.",
  "Am Abend wartete die Fährfrau wieder am Ufer, obwohl niemand mehr über den dunklen Fluss hinüberfahren wollte.",
];

/** Every bar and line class: where it stands, and what it says. */
function drawn(state: EditorState) {
  const found: [number, number, string][] = [];
  for (let bar = state.field(readabilityBars).bars.iter(); bar.value; bar.next())
    found.push([bar.from, bar.to, bar.value.spec.widget?.label ?? bar.value.spec.class]);
  return found;
}

function shown(doc: string) {
  const state = EditorState.create({ doc, extensions: readabilityBars });
  return state.update({ effects: setReadabilityBars.of(labels) }).state;
}

describe("the bars after a change", () => {
  it("are those of the text drawn anew, whatever was typed, joined, split or replaced", () => {
    let seed = 7;
    const pick = (below: number) => {
      seed = (seed * 48271) % 2147483647;
      return seed % below;
    };
    let state = shown(paragraphs.join("\n"));
    let most = 0;
    for (let round = 0; round < 1500; round++) {
      const length = state.doc.length;
      const from = pick(3) ? state.doc.line(1 + pick(state.doc.lines)).from : pick(length + 1);
      const to = Math.min(length, from + (pick(3) ? pick(3) : pick(200)));
      const insert = ["", "n", "\n", " Wort ", `${paragraphs[pick(4)]}\n${paragraphs[pick(4)]}`];
      const more = { from: length, insert: insert[pick(4)] };
      const change = { from, to, insert: insert[pick(insert.length)] };
      state = state.update({ changes: pick(4) || to === length ? change : [change, more] }).state;
      expect(drawn(state), JSON.stringify(change)).toEqual(drawn(shown(state.doc.toString())));
      most = Math.max(most, drawn(state).length);
    }
    expect(most).toBeGreaterThan(8);
  });

  it("go when they are not asked for any more", () => {
    const state = shown(paragraphs.join("\n"));
    expect(drawn(state)).toHaveLength(4);
    expect(drawn(state.update({ effects: setReadabilityBars.of(null) }).state)).toEqual([]);
  });
});
