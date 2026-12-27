import { useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import { quiltorClient, type WritingAssistanceStatus } from "../../platform";
import type { Chapter, Manuscript, WritingIssue } from "./model";
import { isSuperseded, writingAssistanceErrorMessage } from "./writingAssistanceErrors";
import { carryFindings, findWords, foldWord, styleCategory, styleSettings } from "./writingStyle";

type StyleResult = {
  chapterId: string;
  body: string;
  /** The settings the run was made with, to say when they have changed since. */
  settings: string;
  issues: WritingIssue[];
  edited: boolean;
};

type StyleRun = { chapterId: string; phase: "checking" | "error"; error: string };

/**
 * The style run of the chapter. It runs only when the author asks: a style pass is work of its
 * own. Its findings therefore stay while the text is edited and move along with it.
 */
export function useStyleCheck(
  current: Chapter | undefined,
  manuscript: Manuscript,
  status: WritingAssistanceStatus | null,
) {
  const { t } = useI18n();
  const request = useRef<AbortController | null>(null);
  const [result, setResult] = useState<StyleResult | null>(null);
  const [run, setRun] = useState<StyleRun | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const available = !!status?.grammar?.available;
  const settings = styleSettings(manuscript);
  const settingsKey = JSON.stringify(settings);

  // Carried along during render, so no text is ever painted with the places of another one. An
  // answer to a text that was edited meanwhile takes the same way.
  let shown = current && result?.chapterId === current.id ? result : null;
  if (shown && current && shown.body !== current.body) {
    shown = {
      ...shown,
      body: current.body,
      issues: carryFindings(shown.issues, shown.body, current.body),
      edited: true,
    };
    setResult(shown);
  }

  useEffect(() => () => request.current?.abort(), []);

  const check = () => {
    if (!current || !available) return;
    const { id: chapterId, body } = current;
    request.current?.abort();
    const own = new AbortController();
    request.current = own;
    const answered = (issues: WritingIssue[]) => {
      setResult({ chapterId, body, settings: settingsKey, issues, edited: false });
      setRun(null);
    };
    setSelectedId(null);
    if (!body) return answered([]);
    setRun({ chapterId, phase: "checking", error: "" });
    void quiltorClient.application.writingAssistance
      .checkStyle(body, settings, own.signal)
      .then((answer) => {
        if (request.current === own) answered(answer.issues);
      })
      .catch((error) => {
        if (request.current !== own || own.signal.aborted) return;
        // A newer run of this tab brings the answer.
        if (isSuperseded(error)) return setRun(null);
        const message = writingAssistanceErrorMessage(
          error,
          "grammar",
          t,
          status?.grammar?.javaRequired,
        );
        setRun({ chapterId, phase: "error", error: message });
      });
  };

  const found = shown?.issues;
  const off = manuscript.styleGroupsOff;
  const body = current?.body ?? "";
  const { styleWords, styleIgnoredWords } = manuscript;
  // The author's own words need no LanguageTool and no run: they are found as the text stands.
  const ownWords = useMemo(
    () =>
      findWords(body, styleWords).map(
        ({ from, to }): WritingIssue => ({
          id: `own-word-${from}`,
          from,
          to,
          ruleId: "",
          category: "ownWord",
          message: t("styleOwnWordFound"),
          replacements: [],
          style: true,
        }),
      ),
    [body, styleWords, t],
  );
  const issues = useMemo(() => {
    const ignored = new Set(styleIgnoredWords?.map(foldWord));
    const own = new Set(ownWords.map(({ from, to }) => `${from}-${to}`));
    return [
      ...ownWords,
      ...(found ?? []).filter(
        (issue) => !off?.includes(styleCategory(issue)) && !own.has(`${issue.from}-${issue.to}`),
      ),
    ].filter(({ from, to }) => !ignored.has(foldWord(body.slice(from, to))));
  }, [found, off, ownWords, styleIgnoredWords, body]);
  const ownRun = run?.chapterId === current?.id ? run : null;
  return {
    issues,
    selected: issues.find((issue) => issue.id === selectedId) ?? null,
    phase: ownRun?.phase ?? ("idle" as const),
    error: ownRun?.error ?? "",
    /** A run has answered for this chapter. */
    checked: shown !== null,
    /** Text or settings are not those of the run any more. */
    outdated: shown !== null && (shown.edited || shown.settings !== settingsKey),
    check,
    select: (issue: WritingIssue | null) => setSelectedId(issue?.id ?? null),
  };
}

export type StyleCheck = ReturnType<typeof useStyleCheck>;
