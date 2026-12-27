import { useEffect, useRef, useState } from "react";
import { Alert, Button, Checkbox, CollapsibleGroup } from "../../design";
import { type MessageKey, useI18n } from "../../i18n";
import type { WritingAssistanceStatus } from "../../platform";
import { GrammarAttribution, GrammarMissing } from "./GrammarAvailability";
import type { Chapter, Manuscript, WritingIssue } from "./model";
import { NumberSetting } from "./NumberSetting";
import { READABILITY_WORDS } from "./readability";
import { StyleWordList } from "./StyleWordList";
import type { StyleCheck } from "./useStyleCheck";
import type { GrammarPhase } from "./WritingAidInspector.types";
import { WritingCheck, WritingFinding, WritingFindings, WritingRules } from "./WritingCheck";
import {
  SHOWN_CATEGORIES,
  STYLE_CATEGORIES,
  STYLE_THRESHOLDS,
  STYLE_WORDS,
  type StyleCategory,
  type StyleWordField,
  styleCategory,
  styleGroupsOff,
  withGroup,
  withStyleWord,
} from "./writingStyle";
import "./readabilityForms.css";
import "./StyleInspectorPanel.css";

/** So many findings of a category at once; a long chapter has hundreds. */
const STEP = 20;
const LONGEST_LABEL = 80;

const CATEGORY_LABELS: Record<StyleCategory, MessageKey> = {
  ownWord: "styleOwnWord",
  longSentence: "styleLongSentence",
  fillerWord: "styleFillerWord",
  passive: "stylePassive",
  repeatedWord: "styleRepeatedWord",
  phrase: "stylePhrase",
  repeatedBeginning: "styleRepeatedBeginning",
  overusedWord: "styleOverusedWord",
  weakVerb: "styleWeakVerb",
  modalVerb: "styleModalVerb",
  indefiniteMan: "styleIndefiniteMan",
  conjunctionBeginning: "styleConjunctionBeginning",
  simpleText: "styleSimpleText",
  shortSentences: "styleShortSentences",
  other: "styleOther",
};

const THRESHOLD_LABELS: Partial<Record<StyleCategory, MessageKey>> = {
  longSentence: "styleLongSentenceMost",
  fillerWord: "styleFillerWordMost",
  passive: "stylePassiveMost",
  repeatedWord: "styleRepeatedWordDistance",
  phrase: "stylePhraseMost",
};

export type StyleSettingsPatch = Pick<
  Manuscript,
  "styleGroupsOff" | "styleThresholds" | StyleWordField
>;

export interface StyleInspectorPanelProps {
  current: Chapter;
  manuscript: Manuscript;
  status: WritingAssistanceStatus | null;
  style: StyleCheck;
  grammarPhase: GrammarPhase;
  grammarError: string;
  onInstall: () => void;
  /**
   * Shows the place of the finding in the text, and with `enter` goes there. Left out while the
   * editor shows another text than the one that was checked.
   */
  onReveal?: (issue: WritingIssue, enter: boolean) => void;
  onSettings: (patch: StyleSettingsPatch) => void;
}

export function StyleInspectorPanel({
  current,
  manuscript,
  status,
  style,
  grammarPhase,
  grammarError,
  onInstall,
  onReveal,
  onSettings,
}: StyleInspectorPanelProps) {
  const { t } = useI18n();
  const list = useRef<HTMLDivElement | null>(null);
  const [folded, setFolded] = useState<StyleCategory[]>([]);
  const [limits, setLimits] = useState<Partial<Record<StyleCategory, number>>>({});
  const available = !!status?.grammar?.available;
  const supported = status?.grammar?.supported !== false;
  const { issues, selected, phase } = style;
  const checking = phase === "checking";
  const groups = SHOWN_CATEGORIES.map((category) => ({
    category,
    found: issues
      .filter((issue) => styleCategory(issue) === category)
      .sort((first, second) => first.from - second.from),
  })).filter(({ found }) => found.length);

  // A click on a mark in the text selects a finding that may lie in a folded group.
  const [seenSelected, setSeenSelected] = useState(selected?.id);
  if (seenSelected !== selected?.id) {
    setSeenSelected(selected?.id);
    if (selected) setFolded(folded.filter((category) => category !== styleCategory(selected)));
  }
  // biome-ignore lint/correctness/useExhaustiveDependencies: the selected finding is the trigger
  useEffect(() => {
    list.current?.querySelector('[data-selected="true"]')?.scrollIntoView?.({ block: "nearest" });
  }, [selected?.id]);

  return (
    <WritingCheck
      label={t("checkStyle")}
      busyLabel={t("styleChecking")}
      busy={checking}
      disabled={!available}
      onCheck={supported ? style.check : undefined}
      result={
        !available || phase === "error"
          ? undefined
          : checking || !style.checked
            ? ""
            : issues.length
              ? t("grammarIssueCount").replace("{count}", String(issues.length))
              : t("styleNothingFound")
      }
    >
      {/* Before the status is known nothing is said to be missing. */}
      {status && supported && (
        <GrammarMissing status={status} phase={grammarPhase} onInstall={onInstall} />
      )}
      {!supported && <p className="style-note muted">{t("styleUnsupported")}</p>}
      {status && !available && <p className="style-note muted">{t("styleOwnWordsOnly")}</p>}
      {!available && grammarPhase === "error" && (
        <Alert tone="danger">{grammarError || t("grammarCheckError")}</Alert>
      )}
      {phase === "error" && <Alert tone="danger">{style.error}</Alert>}
      {available && !style.checked && phase === "idle" && (
        <p className="style-note muted">{t("styleIntro")}</p>
      )}
      {style.unfinished && !checking && phase !== "error" && (
        <Alert tone="warning" role="status">
          {t("styleUnfinished", {
            checked: style.unfinished.checked,
            total: style.unfinished.total,
          })}
        </Alert>
      )}
      {style.outdated && !checking && <p className="style-note muted">{t("styleOutdated")}</p>}
      <div ref={list}>
        {groups.map(({ category, found }) => {
          const limit = Math.max(
            limits[category] ?? STEP,
            found.findIndex((issue) => issue.id === selected?.id) + 1,
          );
          return (
            <CollapsibleGroup
              key={category}
              id={`style-${category}`}
              title={t(CATEGORY_LABELS[category])}
              count={found.length}
              open={!folded.includes(category)}
              onOpenChange={(open) =>
                setFolded(
                  open ? folded.filter((entry) => entry !== category) : [...folded, category],
                )
              }
            >
              <WritingFindings>
                {found.slice(0, limit).map((issue) => {
                  const text = current.body.slice(issue.from, issue.to);
                  return (
                    <WritingFinding
                      key={issue.id}
                      text={shortened(text)}
                      open={selected?.id === issue.id}
                      onSelect={() => {
                        const open = selected?.id === issue.id;
                        style.select(open ? null : issue);
                        if (!open) onReveal?.(issue, false);
                      }}
                    >
                      <p>{issue.message}</p>
                      {onReveal && (
                        <Button
                          appearance="ghost"
                          size="compact"
                          onClick={() => onReveal(issue, true)}
                        >
                          {t("styleShowInText")}
                        </Button>
                      )}
                      {canBeIgnored(text, manuscript) && (
                        <Button
                          appearance="ghost"
                          size="compact"
                          onClick={() =>
                            onSettings(withStyleWord(manuscript, "styleIgnoredWords", text))
                          }
                        >
                          {t("styleIgnoreWord", { word: text })}
                        </Button>
                      )}
                    </WritingFinding>
                  );
                })}
              </WritingFindings>
              {found.length > limit && (
                <Button
                  appearance="ghost"
                  size="compact"
                  onClick={() => setLimits({ ...limits, [category]: limit + STEP })}
                >
                  {t("writingMore")}
                </Button>
              )}
            </CollapsibleGroup>
          );
        })}
      </div>
      {/* What the three lines beside the text mean, also without a pointer to read a title. */}
      <div className="style-readability">
        <p className="style-note muted">{t("readabilityLegend")}</p>
        <ul>
          {Object.entries(READABILITY_WORDS).map(([step, word]) => (
            <li key={step}>
              <span className={`readability-form is-${step}`} aria-hidden="true" />
              {t(word)}
            </li>
          ))}
        </ul>
      </div>
      <WritingRules label={t("styleWordLists")}>
        <p className="style-note muted">{t("styleWordsHint")}</p>
        <StyleWordList field="styleWords" manuscript={manuscript} onSettings={onSettings} />
        <StyleWordList field="styleIgnoredWords" manuscript={manuscript} onSettings={onSettings} />
      </WritingRules>
      {supported && (
        <WritingRules label={t("writingRules")}>
          {STYLE_CATEGORIES.map((category) => (
            <StyleRule
              key={category}
              category={category}
              manuscript={manuscript}
              onSettings={onSettings}
            />
          ))}
        </WritingRules>
      )}
      <GrammarAttribution status={status} />
    </WritingCheck>
  );
}

/** Only a single word goes on the list of ignored words from here; a sentence never comes again. */
function canBeIgnored(text: string, { styleIgnoredWords }: Manuscript): boolean {
  return (
    /^[\p{L}\p{M}\p{N}’'-]+$/u.test(text) &&
    text.length <= STYLE_WORDS.longest &&
    (styleIgnoredWords?.length ?? 0) < STYLE_WORDS.most
  );
}

/** A whole sentence can be a finding; its beginning is enough to know it again. */
function shortened(text: string): string {
  return text.length > LONGEST_LABEL ? `${text.slice(0, LONGEST_LABEL).trimEnd()} …` : text;
}

function StyleRule({
  category,
  manuscript,
  onSettings,
}: {
  category: StyleCategory;
  manuscript: Manuscript;
  onSettings: (patch: StyleSettingsPatch) => void;
}) {
  const { t } = useI18n();
  const threshold = STYLE_THRESHOLDS[category];
  const thresholdLabel = THRESHOLD_LABELS[category];
  const stored = manuscript.styleThresholds?.[category];
  const off = styleGroupsOff(manuscript);
  const on = !off.includes(category);
  return (
    <div className="style-rule">
      <Checkbox
        label={t(CATEGORY_LABELS[category])}
        checked={on}
        onChange={(event) =>
          onSettings({
            styleGroupsOff: withGroup(off, category, event.target.checked),
          })
        }
      />
      {on && threshold && thresholdLabel && (
        <NumberSetting
          label={t(thresholdLabel)}
          hint={t("stylePreset", { value: threshold.preset })}
          value={Math.min(Math.max(stored ?? threshold.preset, threshold.min), threshold.max)}
          min={threshold.min}
          max={threshold.max}
          step={1}
          onChange={(value) =>
            onSettings({ styleThresholds: { ...manuscript.styleThresholds, [category]: value } })
          }
        />
      )}
    </div>
  );
}
