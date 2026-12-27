import { Dialog } from "../../design";
import { useI18n } from "../../i18n";
import type { Manuscript } from "./model";
import { WordGoal } from "./WordGoal";
import { bookWordCount, MAX_BOOK_WORDS, withWritingGoal } from "./writingGoals";
import "./WritingGoalsDialog.css";

/**
 * The goals of the whole book (T-204). They are set rarely and belong to no chapter, so they
 * have a dialog. Like everything in the manuscript they are kept as they are typed.
 */
export function WritingGoalsDialog({
  manuscript,
  onUpdate,
  onClose,
}: {
  manuscript: Manuscript;
  onUpdate: (next: (manuscript: Manuscript) => Manuscript) => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  return (
    <Dialog open title={t("writingGoals")} closeLabel={t("closeDialog")} onClose={onClose}>
      <div className="writing-goals-dialog">
        <p>{t("writingGoalsHelp")}</p>
        <WordGoal
          label={t("bookWordGoal")}
          progressLabel={t("bookProgress")}
          target={manuscript.writingGoal?.wordTarget}
          max={MAX_BOOK_WORDS}
          words={bookWordCount(manuscript)}
          onChange={(wordTarget) => onUpdate((latest) => withWritingGoal(latest, { wordTarget }))}
        />
      </div>
    </Dialog>
  );
}
