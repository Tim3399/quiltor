import { Alert, Checkbox, ChipAction, ChipList, ListboxSelect } from "../../design";
import { type MessageKey, useI18n } from "../../i18n";
import type { WritingAssistanceStatus } from "../../platform";
import { GrammarAttribution, GrammarMissing } from "./GrammarAvailability";
import type { Chapter, Manuscript, WritingIssue } from "./model";
import type { GrammarPhase } from "./WritingAidInspector.types";
import { WritingCheck, WritingFinding, WritingFindings, WritingRules } from "./WritingCheck";
import { GRAMMAR_GROUPS, withGroup } from "./writingStyle";

const GROUP_LABELS: Record<(typeof GRAMMAR_GROUPS)[number], MessageKey> = {
  grammar: "grammar",
  spelling: "grammarGroupSpelling",
  punctuation: "grammarGroupPunctuation",
  style: "grammarGroupStyle",
};

export interface GrammarInspectorPanelProps {
  current: Chapter;
  manuscript: Manuscript;
  status: WritingAssistanceStatus | null;
  issues: WritingIssue[];
  /** Whether `issues` is what a check said about this very text; only then "none" means none. */
  checked: boolean;
  selectedIssue: WritingIssue | null;
  phase: GrammarPhase;
  /** Shown while `phase` is "error"; the generic sentence when empty. */
  errorMessage?: string;
  onCheck: () => void;
  onInstall: () => void;
  onSelectIssue: (issue: WritingIssue | null) => void;
  onApplyIssue: (issue: WritingIssue, replacement: string) => void;
  onGrammarMode: (mode: Manuscript["grammarMode"]) => void;
  onGroupsOff: (groups: string[]) => void;
}

export function GrammarInspectorPanel({
  current,
  manuscript,
  status,
  issues,
  checked,
  selectedIssue,
  phase,
  errorMessage,
  onCheck,
  onInstall,
  onSelectIssue,
  onApplyIssue,
  onGrammarMode,
  onGroupsOff,
}: GrammarInspectorPanelProps) {
  const { t } = useI18n();
  const grammar = status?.grammar;
  const mode = manuscript.grammarMode || "manual";

  return (
    <WritingCheck
      label={t("checkText")}
      busyLabel={t("grammarChecking")}
      busy={phase === "checking"}
      onCheck={onCheck}
      result={
        !grammar?.available || phase === "error"
          ? undefined
          : phase === "checking"
            ? ""
            : phase === "pending"
              ? t("grammarPending")
              : issues.length
                ? t("grammarIssueCount").replace("{count}", String(issues.length))
                : checked
                  ? t("grammarReady")
                  : ""
      }
    >
      <GrammarMissing status={status} phase={phase} onInstall={onInstall} />
      {phase === "error" && <Alert tone="danger">{errorMessage || t("grammarCheckError")}</Alert>}
      {!!issues.length && (
        <WritingFindings>
          {issues.map((issue) => {
            const open = selectedIssue?.id === issue.id;
            return (
              <WritingFinding
                key={issue.id}
                text={current.body.slice(issue.from, issue.to) || t("grammar")}
                description={issue.category || t("grammar")}
                open={open}
                onSelect={() => onSelectIssue(open ? null : issue)}
              >
                <p>{issue.message}</p>
                {!!issue.replacements.length && (
                  <ChipList className="writing-values" label={t("grammar")}>
                    {issue.replacements.map((value) => (
                      <ChipAction
                        className="writing-value"
                        key={value}
                        onClick={() => onApplyIssue(issue, value)}
                      >
                        {value}
                      </ChipAction>
                    ))}
                  </ChipList>
                )}
              </WritingFinding>
            );
          })}
        </WritingFindings>
      )}
      <ListboxSelect
        className="grammar-mode"
        label={t("grammarMode")}
        value={mode}
        options={[
          { value: "manual", label: t("grammarManual") },
          { value: "automatic", label: t("grammarAutomatic") },
        ]}
        onChange={onGrammarMode}
      />
      {grammar?.available && (
        <WritingRules label={t("writingRules")}>
          {GRAMMAR_GROUPS.map((group) => (
            <Checkbox
              key={group}
              label={t(GROUP_LABELS[group])}
              checked={!manuscript.grammarGroupsOff?.includes(group)}
              onChange={(event) =>
                onGroupsOff(withGroup(manuscript.grammarGroupsOff, group, event.target.checked))
              }
            />
          ))}
          <p className="grammar-rules__note muted">{t("grammarRulesNextRun")}</p>
        </WritingRules>
      )}
      <GrammarAttribution status={status} />
    </WritingCheck>
  );
}
