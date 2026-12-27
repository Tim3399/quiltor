import { Alert, ChipAction, ChipList, ListboxSelect } from "../../design";
import { useI18n } from "../../i18n";
import type { WritingAssistanceStatus } from "../../platform";
import { GrammarAttribution, GrammarMissing } from "./GrammarAvailability";
import type { Chapter, Manuscript, WritingIssue } from "./model";
import type { GrammarPhase } from "./WritingAidInspector.types";
import { WritingCheck, WritingFinding, WritingFindings } from "./WritingCheck";

export interface GrammarInspectorPanelProps {
  current: Chapter;
  manuscript: Manuscript;
  status: WritingAssistanceStatus | null;
  issues: WritingIssue[];
  selectedIssue: WritingIssue | null;
  phase: GrammarPhase;
  /** Shown while `phase` is "error"; the generic sentence when empty. */
  errorMessage?: string;
  onCheck: () => void;
  onInstall: () => void;
  onSelectIssue: (issue: WritingIssue | null) => void;
  onApplyIssue: (issue: WritingIssue, replacement: string) => void;
  onGrammarMode: (mode: Manuscript["grammarMode"]) => void;
}

export function GrammarInspectorPanel({
  current,
  manuscript,
  status,
  issues,
  selectedIssue,
  phase,
  errorMessage,
  onCheck,
  onInstall,
  onSelectIssue,
  onApplyIssue,
  onGrammarMode,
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
                : t("grammarReady")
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
      <GrammarAttribution status={status} />
    </WritingCheck>
  );
}
