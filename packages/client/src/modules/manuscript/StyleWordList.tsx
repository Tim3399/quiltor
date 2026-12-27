import { ChipList, RemovableChip } from "../../design";
import { type MessageKey, useI18n } from "../../i18n";
import { AddWordForm } from "./AddWordForm";
import type { Manuscript } from "./model";
import { STYLE_WORDS, type StyleWordField, withStyleWord } from "./writingStyle";

const TEXTS: Record<StyleWordField, { label: MessageKey; add: MessageKey }> = {
  styleWords: { label: "styleWords", add: "styleWordsAdd" },
  styleIgnoredWords: { label: "styleIgnoredWords", add: "styleIgnoredWordsAdd" },
};

interface StyleWordListProps {
  field: StyleWordField;
  manuscript: Manuscript;
  onSettings: (patch: Pick<Manuscript, StyleWordField>) => void;
}

/** One of the two word lists of the style tab: a word is added, or removed again. */
export function StyleWordList({ field, manuscript, onSettings }: StyleWordListProps) {
  const { t } = useI18n();
  const words = manuscript[field] ?? [];
  const full = words.length >= STYLE_WORDS.most;
  const label = t(TEXTS[field].label);
  return (
    <div className="style-words">
      <AddWordForm
        label={label}
        addLabel={t(TEXTS[field].add)}
        hint={full ? t("styleWordsFull", { count: STYLE_WORDS.most }) : undefined}
        maxLength={STYLE_WORDS.longest}
        disabled={full}
        onAdd={(word) => {
          const patch = withStyleWord(manuscript, field, word);
          if (Object.keys(patch).length) onSettings(patch);
        }}
      />
      {words.length > 0 && (
        <ChipList label={label}>
          {words.map((word, index) => (
            <RemovableChip
              // biome-ignore lint/suspicious/noArrayIndexKey: a stored list may hold a word twice
              key={`${word}-${index}`}
              removeLabel={t("removeTerm").replace("{word}", word)}
              onRemove={() => onSettings({ [field]: words.filter((_, at) => at !== index) })}
            >
              {word}
            </RemovableChip>
          ))}
        </ChipList>
      )}
    </div>
  );
}
