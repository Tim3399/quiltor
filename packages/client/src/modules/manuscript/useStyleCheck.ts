import { useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import {
  type ParagraphsChecked,
  quiltorClient,
  type WritingAssistanceStatus,
} from "../../platform";
import type { Chapter, Manuscript, WritingIssue } from "./model";
import { isSuperseded, writingAssistanceErrorMessage } from "./writingAssistanceErrors";
import {
  carryFindings,
  findWords,
  foldWord,
  styleCategory,
  styleGroupsOff,
  styleSettings,
} from "./writingStyle";

/** The longest chapter the server checks, in characters. */
const LONGEST_TEXT = 200_000;

type StyleResult = {
  body: string;
  /** The settings the run was made with, to say when they have changed since. */
  settings: string;
  issues: WritingIssue[];
  /** How far the run came, when it did not reach the end of the chapter. */
  unfinished: ParagraphsChecked | null;
  edited: boolean;
};

type StyleRun = { chapterId: string; phase: "checking" | "error"; error: string };

/** The finding that is open, with the text its place belongs to. */
type StyleSelection = { chapterId: string; body: string; issue: WritingIssue };

const ownWordId = (from: number) => `own-word-${from}`;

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
  // By chapter: the answer for one leaves the findings of another alone.
  const [results, setResults] = useState<Record<string, StyleResult>>({});
  const [run, setRun] = useState<StyleRun | null>(null);
  const [selection, setSelection] = useState<StyleSelection | null>(null);
  const available = !!status?.grammar?.available;
  const settings = styleSettings(manuscript);
  const settingsKey = JSON.stringify(settings);

  // Carried along during render, so no text is ever painted with the places of another one. An
  // answer to a text that was edited meanwhile takes the same way.
  let shown = (current && results[current.id]) ?? null;
  if (shown && current && shown.body !== current.body) {
    shown = {
      ...shown,
      body: current.body,
      issues: carryFindings(shown.issues, shown.body, current.body),
      edited: true,
    };
    setResults({ ...results, [current.id]: shown });
  }
  let open = current && selection?.chapterId === current.id ? selection : null;
  if (open && current && open.body !== current.body) {
    const [issue] = carryFindings([open.issue], open.body, current.body);
    open = issue ? { ...open, body: current.body, issue } : null;
    setSelection(open);
  }

  useEffect(() => () => request.current?.abort(), []);

  const check = () => {
    if (!current || !available) return;
    const { id: chapterId, body } = current;
    request.current?.abort();
    const own = new AbortController();
    request.current = own;
    const answered = (issues: WritingIssue[], paragraphs?: ParagraphsChecked) => {
      const unfinished = paragraphs && paragraphs.checked < paragraphs.total ? paragraphs : null;
      const answer = { body, settings: settingsKey, issues, unfinished, edited: false };
      setResults((all) => ({ ...all, [chapterId]: answer }));
      setRun(null);
    };
    setSelection(null);
    if (!body) return answered([]);
    // The server counts characters, a string its halves: only a long text is counted in full.
    if (body.length > LONGEST_TEXT && Array.from(body).length > LONGEST_TEXT)
      return setRun({ chapterId, phase: "error", error: t("styleTooLong") });
    setRun({ chapterId, phase: "checking", error: "" });
    void quiltorClient.application.writingAssistance
      .checkStyle(body, settings, own.signal)
      .then((answer) => {
        if (request.current === own) answered(answer.issues, answer.paragraphs);
      })
      .catch((error) => {
        if (request.current !== own || own.signal.aborted) return;
        // A newer run of this tab brings the answer.
        if (isSuperseded(error)) return setRun(null);
        const message = writingAssistanceErrorMessage(
          error,
          "style",
          t,
          status?.grammar?.javaRequired,
        );
        setRun({ chapterId, phase: "error", error: message });
      });
  };

  const found = shown?.issues;
  const off = styleGroupsOff(manuscript);
  const body = current?.body ?? "";
  const { styleWords, styleIgnoredWords } = manuscript;
  // The author's own words need no LanguageTool and no run: they are found as the text stands.
  const ownWords = useMemo(
    () =>
      findWords(body, styleWords).map(
        ({ from, to }): WritingIssue => ({
          id: ownWordId(from),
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
        (issue) => !off.includes(styleCategory(issue)) && !own.has(`${issue.from}-${issue.to}`),
      ),
    ].filter(({ from, to }) => !ignored.has(foldWord(body.slice(from, to))));
  }, [found, off, ownWords, styleIgnoredWords, body]);
  // The id of an own word is its place, so it moves with the text; that of a finding stays.
  const selectedId =
    open && (open.issue.category === "ownWord" ? ownWordId(open.issue.from) : open.issue.id);
  const ownRun = run?.chapterId === current?.id ? run : null;
  return {
    issues,
    selected: issues.find((issue) => issue.id === selectedId) ?? null,
    phase: ownRun?.phase ?? ("idle" as const),
    error: ownRun?.error ?? "",
    /** A run has answered for this chapter. */
    checked: shown !== null,
    unfinished: shown?.unfinished ?? null,
    /** Text or settings are not those of the run any more. */
    outdated: shown !== null && (shown.edited || shown.settings !== settingsKey),
    check,
    select: (issue: WritingIssue | null) =>
      setSelection(issue && current ? { chapterId: current.id, body: current.body, issue } : null),
  };
}

export type StyleCheck = ReturnType<typeof useStyleCheck>;
