import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  BookOpen,
  ChevronLeft,
  ChevronRight,
  Copy,
  MoreHorizontal,
  PanelRightOpen,
} from "lucide-react";
import type { ReactNode } from "react";
import { Button, DropdownMenu, IconButton, MenuItem } from "../../../design";
import type { Translate } from "../../../i18n";
import type { TimelineMoment } from "../model";
import "./MomentHeader.css";

export type TimelineChapterReference = Readonly<{
  id: string;
  title: string;
}>;

/** Why a moment cannot be deleted: the chapters whose story time starts or ends on it. */
export function timelineMomentUsageText(
  t: Translate,
  chapterReferences: readonly TimelineChapterReference[],
  reason = true,
): string {
  const single = chapterReferences.length === 1;
  return t(
    reason
      ? single
        ? "timelineMomentUsedByChapter"
        : "timelineMomentUsedByChapters"
      : single
        ? "timelineMomentUsedNote"
        : "timelineMomentUsedNotePlural",
    {
      count: chapterReferences.length,
      chapters: chapterReferences
        .map((chapter) => t("quotedText", { text: chapter.title || t("untitled") }))
        .join(", "),
    },
  );
}

const chapterTitle = (t: Translate, chapter: TimelineChapterReference) =>
  chapter.title || t("untitled");

/**
 * The slim line above the state changes: the stepper, the moment's name and the way to its panel.
 * The moment's form lives in the detail panel (T-258); this is what stays when the panel is shut.
 */
export function MomentSlimLine({
  moment,
  index,
  total,
  changeCount,
  panelOpen,
  notice,
  onSelectPrevious,
  onSelectNext,
  onOpenPanel,
  t,
}: {
  moment: TimelineMoment;
  index: number;
  total: number;
  changeCount: number;
  panelOpen: boolean;
  /** A refused change, shown under the line while the panel does not cover it. */
  notice?: ReactNode;
  onSelectPrevious: () => void;
  onSelectNext: () => void;
  onOpenPanel: () => void;
  t: Translate;
}) {
  return (
    <header className="moment-slim">
      <div className="moment-slim__stepper">
        <IconButton
          label={t("timelinePrevious")}
          icon={<ChevronLeft />}
          disabled={index <= 0}
          onClick={onSelectPrevious}
        />
        <span>{t("timelineOf", { current: index + 1, total })}</span>
        <IconButton
          label={t("timelineNext")}
          icon={<ChevronRight />}
          disabled={index >= total - 1}
          onClick={onSelectNext}
        />
      </div>
      <div className="moment-slim__title">
        <span>{t("timelinePoint", { number: index + 1 })}</span>
        <h1>{moment.title || t("untitled")}</h1>
        <small>{t("timelineOwnChanges", { count: changeCount })}</small>
      </div>
      {!panelOpen && (
        <Button
          className="moment-slim__open"
          appearance="secondary"
          icon={<PanelRightOpen />}
          data-panel-opener=""
          onClick={onOpenPanel}
        >
          {t("timelineOpenPanel")}
        </Button>
      )}
      {notice}
    </header>
  );
}

/** The chapters whose story time stands on this moment, with the way to the first one. */
export function MomentChapterUsage({
  chapterReferences,
  onOpenChapter,
  t,
}: {
  chapterReferences: readonly TimelineChapterReference[];
  onOpenChapter?: (chapterId: string) => void;
  t: Translate;
}) {
  if (!chapterReferences.length) return null;
  return (
    <div className="storyboard-chapter-usage moment-note">
      <BookOpen aria-hidden="true" />
      {/* Which chapter uses the moment; why that blocks deleting stands under the delete button. */}
      <p>{timelineMomentUsageText(t, chapterReferences, false)}</p>
      {onOpenChapter && (
        <Button
          className="storyboard-chapter-action moment-note__action"
          onClick={() => onOpenChapter(chapterReferences[0].id)}
        >
          {t("timelineOpenChapter", { chapter: chapterTitle(t, chapterReferences[0]) })}
        </Button>
      )}
    </div>
  );
}

/** A change that would reverse a chapter's story-time range was refused; this says so. */
export function MomentRangeConflict({
  conflict,
  onOpenChapter,
  t,
}: {
  conflict: TimelineChapterReference | null;
  onOpenChapter?: (chapterId: string) => void;
  t: Translate;
}) {
  if (!conflict) return null;
  return (
    <div className="storyboard-range-conflict moment-note" role="alert">
      <AlertTriangle aria-hidden="true" />
      <p>
        <strong>{t("timelineRangeConflictTitle")}</strong>
        <span>{t("timelineRangeConflictDescription", { chapter: chapterTitle(t, conflict) })}</span>
      </p>
      {onOpenChapter && (
        <Button
          className="storyboard-chapter-action moment-note__action"
          onClick={() => onOpenChapter(conflict.id)}
        >
          {t("timelineOpenChapter", { chapter: chapterTitle(t, conflict) })}
        </Button>
      )}
    </div>
  );
}

/** The rarer handles of a moment, in the "…" of its panel: earlier, later, duplicate. */
export function MomentPanelMenu({
  index,
  total,
  onMoveEarlier,
  onMoveLater,
  onDuplicate,
  t,
}: {
  index: number;
  total: number;
  onMoveEarlier: () => void;
  onMoveLater: () => void;
  onDuplicate: () => void;
  t: Translate;
}) {
  return (
    <DropdownMenu
      label={t("timelineActions")}
      renderTrigger={({ ref, ...triggerProps }) => (
        <IconButton
          {...triggerProps}
          ref={ref}
          label={t("timelineActions")}
          icon={<MoreHorizontal />}
          size="touch"
        />
      )}
    >
      <MenuItem
        icon={<ArrowUp />}
        label={t("timelineEarlier")}
        disabled={index === 0}
        onSelect={onMoveEarlier}
      />
      <MenuItem
        icon={<ArrowDown />}
        label={t("timelineLater")}
        disabled={index === total - 1}
        onSelect={onMoveLater}
      />
      <MenuItem icon={<Copy />} label={t("timelineDuplicate")} onSelect={onDuplicate} />
    </DropdownMenu>
  );
}
