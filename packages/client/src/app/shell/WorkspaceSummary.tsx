import { memo } from "react";
import { StatusBarItem } from "../../design";
import { useI18n } from "../../i18n";
import {
  bookWordCount,
  chaptersInBook,
  type Manuscript,
  standardPages,
} from "../../modules/manuscript";
import { countBoardElements, type FigureState } from "../../modules/story-world";
import type { StoryboardState } from "../../modules/storyboard";
import type { Workspace } from "../../shared";

/**
 * What is open, for the status line. The numbers are here anyway; every workspace counts the
 * thing it can give an account of.
 */
export const WorkspaceSummary = memo(function WorkspaceSummary({
  workspace,
  manuscript,
  figures,
  storyboards,
  dailyTarget,
  wordsToday,
  showsToday,
}: {
  workspace: Workspace;
  manuscript: Manuscript | null;
  figures: FigureState | null;
  storyboards: StoryboardState | null;
  dailyTarget: number | undefined;
  wordsToday: number;
  /** Whether the words of today are said at all. */
  showsToday: boolean;
}) {
  const { t, locale } = useI18n();
  if (workspace === "text") {
    const bookChapters = manuscript ? chaptersInBook(manuscript) : [];
    const words = manuscript ? bookWordCount(manuscript) : 0;
    const target = manuscript?.writingGoal?.wordTarget;
    const todayEntry = showsToday && (
      <StatusBarItem essential={dailyTarget !== undefined}>
        {dailyTarget === undefined
          ? t(wordsToday === 1 ? "todayWordsOne" : "todayWords", {
              words: wordsToday.toLocaleString(locale),
            })
          : t(dailyTarget === 1 ? "todayWordsOfOne" : "todayWordsOfTarget", {
              words: wordsToday.toLocaleString(locale),
              target: dailyTarget.toLocaleString(locale),
            })}
      </StatusBarItem>
    );
    return (
      <>
        {dailyTarget !== undefined && todayEntry}
        <StatusBarItem>{t("nChapters", { n: bookChapters.length })}</StatusBarItem>
        <StatusBarItem>
          {t("nStandardPages", {
            n: standardPages(words, locale),
          })}
        </StatusBarItem>
        <StatusBarItem>
          {target
            ? t(target === 1 ? "wordsOfOne" : "wordsOfTarget", {
                words: words.toLocaleString(locale),
                target: target.toLocaleString(locale),
              })
            : t("nWordsTotal", { n: words.toLocaleString(locale) })}
        </StatusBarItem>
        {/* Without a goal it stands last, so nothing moves when it appears. */}
        {dailyTarget === undefined && todayEntry}
      </>
    );
  }
  if (workspace === "storyboard") {
    return (
      <StatusBarItem>
        {t("storyboardNodeCount", { count: storyboards?.nodes.length ?? 0 })}
      </StatusBarItem>
    );
  }
  return (
    <>
      <StatusBarItem>
        {t("nElements", { n: countBoardElements(figures?.nodes ?? []) })}
      </StatusBarItem>
      <StatusBarItem>{t("nRelationships", { n: figures?.edges.length ?? 0 })}</StatusBarItem>
    </>
  );
});
