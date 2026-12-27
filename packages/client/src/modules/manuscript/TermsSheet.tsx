import {
  Button,
  ChipList,
  EmptyState,
  RemovableChip,
  Sheet,
  SheetBody,
  SheetHeader,
} from "../../design";
import { useI18n } from "../../i18n";
import { AddWordForm } from "./AddWordForm";
import type { Manuscript } from "./model";
import "./TermsSheet.css";

interface TermsSheetProps {
  open: boolean;
  manuscript: Manuscript;
  onChange: (manuscript: Manuscript) => void;
  onInsert: (value: string) => void;
  onClose: () => void;
}

export function TermsSheet({ open, manuscript, onChange, onInsert, onClose }: TermsSheetProps) {
  const { t } = useI18n();
  const projectDictionary = manuscript.words || [];
  const addWord = (value: string) => {
    if (
      !projectDictionary.some(
        (item) =>
          (typeof item === "string" ? item : item.w).toLocaleLowerCase("de-DE") ===
          value.toLocaleLowerCase("de-DE"),
      )
    )
      onChange({ ...manuscript, words: [...projectDictionary, { w: value, d: "" }] });
  };

  return (
    <Sheet open={open} label={t("ownTerms")} onClose={onClose}>
      <SheetHeader title={t("ownTerms")} closeLabel={t("close")} onClose={onClose} />
      <SheetBody className="terms-sheet">
        <p className="muted">{t("ownTermsIntro")}</p>
        <AddWordForm
          autofocus
          label={t("newTerm")}
          labelHidden
          placeholder={t("addTerm")}
          addLabel={t("addTerm")}
          onAdd={addWord}
        />
        {projectDictionary.length ? (
          <ChipList className="editable-chips" label={t("ownTerms")}>
            {projectDictionary.map((item, index) => {
              const word = typeof item === "string" ? item : item.w;
              return (
                <RemovableChip
                  key={word}
                  className="terms-sheet__chip"
                  removeLabel={t("removeTerm").replace("{word}", word)}
                  onRemove={() =>
                    onChange({
                      ...manuscript,
                      words: projectDictionary.filter((_, itemIndex) => itemIndex !== index),
                    })
                  }
                >
                  <Button
                    className="terms-sheet__term-action"
                    appearance="ghost"
                    size="compact"
                    onClick={() => onInsert(word)}
                  >
                    {word}
                  </Button>
                </RemovableChip>
              );
            })}
          </ChipList>
        ) : (
          <EmptyState title={t("ownTermsEmpty")} headingLevel={3} size="compact" />
        )}
      </SheetBody>
    </Sheet>
  );
}
