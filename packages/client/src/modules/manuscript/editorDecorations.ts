import {
  type Range,
  StateEffect,
  type StateEffectType,
  StateField,
  type Text,
} from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, WidgetType } from "@codemirror/view";
import type { VersionDiffProjection } from "../history";
import { normalizeMarks } from "./marks";
import type { EntityMention, TextMark, WritingIssue } from "./model";
import { type ReadabilityStep, readParagraph } from "./readability";
import "./readabilityForms.css";

type SearchDecorationState = {
  matches: Array<{ from: number; to: number }>;
  active: { from: number; to: number } | null;
};

export const setMentionDecorations = StateEffect.define<EntityMention[]>();
export const setMarkDecorations = StateEffect.define<TextMark[]>();
export const setIssueDecorations = StateEffect.define<WritingIssue[]>();
export const setSearchDecorations = StateEffect.define<SearchDecorationState>();
export const setVersionDiffDecorations = StateEffect.define<{
  projection: VersionDiffProjection | null;
  addedLabel: string;
  addedLineBreakLabel: string;
  removedLabel: string;
  formattingAddedLabels: Record<"bold" | "italic", string>;
  formattingRemovedLabels: Record<"bold" | "italic", string>;
}>();

// A browser paints ::selection only while the element has focus, so the moment the
// writer reaches into the inspector the marked passage looks unmarked. This keeps the
// range the writing aid is working on visible for as long as it is held.
export const setHeldSelection = StateEffect.define<{ from: number; to: number } | null>();

/** Ranges drawn from the last `effect`, and carried along with every edit until the next one. */
function decorationField<T>(
  effect: StateEffectType<T>,
  draw: (value: T, length: number) => Range<Decoration>[],
) {
  return StateField.define({
    create: () => Decoration.none,
    update(value, transaction) {
      value = value.map(transaction.changes);
      for (const each of transaction.effects)
        if (each.is(effect))
          value = Decoration.set(draw(each.value, transaction.newDoc.length), true);
      return value;
    },
    provide: (field) => EditorView.decorations.from(field),
  });
}

const mentionDecorations = decorationField(setMentionDecorations, (mentions) =>
  mentions.map((mention) =>
    Decoration.mark({
      class: "entity-mention",
      attributes: { "data-mention-id": mention.id },
    }).range(mention.from, mention.to),
  ),
);

// Bold and italic are ranges over the body, never characters in it, so they are drawn the
// same way a mention is -- and, like a mention, they are mapped through every edit so that
// typing in front of a marked passage moves the mark along instead of leaving it behind.
const markDecorations = decorationField(setMarkDecorations, (marks, length) =>
  normalizeMarks(marks, length).map((mark) =>
    Decoration.mark({ class: `text-${mark.kind}` }).range(mark.from, mark.to),
  ),
);

const issueDecorations = decorationField(setIssueDecorations, (issues, length) =>
  issues
    // Found in a longer, older text: a range behind the end throws with the next key.
    .filter((issue) => issue.to <= length)
    .map((issue) =>
      Decoration.mark({
        class: issue.style ? "writing-issue is-style" : "writing-issue",
        attributes: { "data-writing-issue": issue.id },
      }).range(issue.from, issue.to),
    ),
);

/** The words for the three steps; `null` takes the bars away. */
export const setReadabilityBars = StateEffect.define<Record<ReadabilityStep, string> | null>();

class ReadabilityBarWidget extends WidgetType {
  constructor(
    readonly step: ReadabilityStep,
    readonly label: string,
  ) {
    super();
  }

  eq(other: ReadabilityBarWidget) {
    return other.step === this.step && other.label === this.label;
  }

  toDOM() {
    const bar = document.createElement("span");
    bar.className = `readability-bar readability-form is-${this.step}`;
    bar.setAttribute("role", "img");
    bar.setAttribute("aria-label", this.label);
    bar.title = this.label;
    return bar;
  }

  ignoreEvent() {
    return true;
  }
}

/** The bars of the lines `first` to `last`; a short paragraph says too little to have one. */
function barsOf(doc: Text, labels: Record<ReadabilityStep, string>, first: number, last: number) {
  const found: Range<Decoration>[] = [];
  for (let number = first; number <= last; number++) {
    const { from, text } = doc.line(number);
    const read = readParagraph(text);
    if (!read) continue;
    const widget = new ReadabilityBarWidget(read.step, labels[read.step]);
    found.push(
      Decoration.line({ class: "has-readability" }).range(from),
      Decoration.widget({ widget, side: -1 }).range(from),
    );
  }
  return found;
}

export const readabilityBars = StateField.define<{
  labels: Record<ReadabilityStep, string> | null;
  bars: DecorationSet;
}>({
  create: () => ({ labels: null, bars: Decoration.none }),
  update(value, transaction) {
    const doc = transaction.state.doc;
    let { labels } = value;
    for (const each of transaction.effects) if (each.is(setReadabilityBars)) labels = each.value;
    if (!labels) return value.labels ? { labels, bars: Decoration.none } : value;
    if (labels !== value.labels)
      return { labels, bars: Decoration.set(barsOf(doc, labels, 1, doc.lines), true) };
    if (!transaction.docChanged) return value;
    // Only the paragraphs a change touched are read again: a key press in a long chapter is one.
    let bars = value.bars.map(transaction.changes);
    const words = labels;
    transaction.changes.iterChangedRanges((_fromBefore, _toBefore, from, to) => {
      const [first, last] = [doc.lineAt(from), doc.lineAt(to)];
      bars = bars.update({
        filterFrom: first.from,
        filterTo: last.to,
        filter: () => false,
        add: barsOf(doc, words, first.number, last.number),
        sort: true,
      });
    });
    return { labels, bars };
  },
  provide: (field) => EditorView.decorations.from(field, (value) => value.bars),
});

const heldSelectionDecoration = decorationField(setHeldSelection, (held, length) =>
  held && held.to > held.from && held.to <= length
    ? [Decoration.mark({ class: "held-selection" }).range(held.from, held.to)]
    : [],
);

const searchDecorations = decorationField(setSearchDecorations, ({ matches, active }, length) =>
  matches
    .filter((match) => match.from >= 0 && match.to > match.from && match.to <= length)
    .map((match) =>
      Decoration.mark({
        class:
          active?.from === match.from && active.to === match.to
            ? "text-search-match is-active"
            : "text-search-match",
      }).range(match.from, match.to),
    ),
);

class RemovedTextWidget extends WidgetType {
  constructor(
    readonly text: string,
    readonly label: string,
  ) {
    super();
  }

  eq(other: RemovedTextWidget) {
    return other.text === this.text && other.label === this.label;
  }

  toDOM() {
    const removed = document.createElement("span");
    removed.className = "version-diff-removed";
    removed.setAttribute("aria-label", `${this.label}: ${this.text}`);
    // A line break at a widget edge otherwise occupies space without leaving a visible clue.
    removed.textContent = this.text.replace(/^\n/, "↵\n").replace(/\n$/, "\n↵");
    return removed;
  }

  ignoreEvent() {
    return true;
  }
}

class AddedLineBreakWidget extends WidgetType {
  constructor(readonly label: string) {
    super();
  }

  eq(other: AddedLineBreakWidget) {
    return other.label === this.label;
  }

  toDOM() {
    const indicator = document.createElement("span");
    indicator.className = "version-diff-added version-diff-line-break";
    indicator.setAttribute("aria-label", this.label);
    indicator.title = this.label;
    indicator.textContent = "↵";
    return indicator;
  }

  ignoreEvent() {
    return true;
  }
}

const versionDiffDecorations = decorationField(
  setVersionDiffDecorations,
  ({ projection, ...labels }) => {
    if (!projection) return [];
    const changes = projection.changes.flatMap((change) => {
      if (change.kind === "removed") {
        return Decoration.widget({
          widget: new RemovedTextWidget(change.text, labels.removedLabel),
          side: -1,
        }).range(change.at);
      }
      const additions = [
        Decoration.mark({
          class: "version-diff-added",
          attributes: { "aria-label": labels.addedLabel },
        }).range(change.from, change.to),
      ];
      for (
        let index = change.text.indexOf("\n");
        index >= 0;
        index = change.text.indexOf("\n", index + 1)
      ) {
        additions.push(
          Decoration.widget({
            widget: new AddedLineBreakWidget(labels.addedLineBreakLabel),
            side: -1,
          }).range(change.from + index),
        );
      }
      return additions;
    });
    const formatting = projection.formattingChanges.map((change) => {
      const added = change.kind === "format-added";
      const label = (added ? labels.formattingAddedLabels : labels.formattingRemovedLabels)[
        change.markKind
      ];
      return Decoration.mark({
        class: added ? "version-diff-format-added" : "version-diff-format-removed",
        attributes: { "aria-label": label, title: label },
      }).range(change.from, change.to);
    });
    return [...changes, ...formatting];
  },
);

export const editorDecorationExtensions = [
  mentionDecorations,
  markDecorations,
  issueDecorations,
  heldSelectionDecoration,
  readabilityBars,
  searchDecorations,
  versionDiffDecorations,
];
