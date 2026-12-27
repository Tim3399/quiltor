import { Dialog } from "../../design";
import { useI18n } from "../../i18n";
import { MAX_BOOK_WORDS, MAX_DAILY_WORDS } from "../../platform";
import { DueDateField } from "./DueDateField";
import { duePlan } from "./dueDate";
import { GardenMinimumField } from "./GardenMinimumField";
import type { Manuscript } from "./model";
import { WordGoal } from "./WordGoal";
import { wordsWrittenOn } from "./writingDays";
import { gardenMinimum, withGardenMinimum } from "./writingGarden";
import { bookWordCount, withWritingGoal } from "./writingGoals";
import "./WritingGoalsDialog.css";

/**
 * The goals of the whole book (T-204). They are set rarely and belong to no chapter, so they
 * have a dialog. Each is taken over when its field is left, with Enter, or when the dialog goes.
 */
export function WritingGoalsDialog({
  manuscript,
  today,
  focus,
  onUpdate,
  onClose,
}: {
  manuscript: Manuscript;
  /** The author's calendar day. */
  today: string;
  /** The field the author came for; without it the dialog opens as every other. */
  focus?: "gardenMinimum";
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
        <WordGoal
          label={t("dailyWordGoal")}
          progressLabel={t("dailyProgress")}
          target={manuscript.writingGoal?.dailyWords}
          max={MAX_DAILY_WORDS}
          words={wordsWrittenOn(manuscript, today)}
          onChange={(dailyWords) => onUpdate((latest) => withWritingGoal(latest, { dailyWords }))}
        />
        <p>{t("dailyWordGoalHelp")}</p>
        <DueDateField
          value={manuscript.writingGoal?.dueDate}
          plan={duePlan(manuscript, today)}
          onChange={(dueDate) => onUpdate((latest) => withWritingGoal(latest, { dueDate }))}
        />
        <GardenMinimumField
          value={gardenMinimum(manuscript)}
          focused={focus === "gardenMinimum"}
          onChange={(words) => onUpdate((latest) => withGardenMinimum(latest, words, today))}
        />
      </div>
    </Dialog>
  );
}
