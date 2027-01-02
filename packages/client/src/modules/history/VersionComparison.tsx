import { useEffect, useMemo, useState } from "react";
import { Alert, Button, EmptyState } from "../../design";
import type { Translate } from "../../i18n";
import { useI18n } from "../../i18n";
import { applicationErrorMessage, isComparisonBusy, quiltorClient } from "../../platform";
import { GAP_MARK, parseDiff } from "./diffSegments";
import type { SnapshotInfo } from "./model";
import type { PathKind } from "./pathNames";

/** The comparison of a version, or of the current state, with the one before it. */
export function useVersionComparison(commits: SnapshotInfo[], ready: boolean) {
  const { t } = useI18n();
  const [selected, setSelected] = useState("WORK");
  const [word, setWord] = useState(true);
  const [all, setAll] = useState(false);
  const [result, setResult] = useState<{
    diff: string;
    empty: string;
    byWord?: boolean;
    rough?: boolean;
    busy?: boolean;
  } | null>(null);
  const [asked, setAsked] = useState(0);
  const [open, setOpen] = useState<Set<string>>(new Set());
  // A new comparison drops the previous diff while it loads.
  const [comparison, setComparison] = useState({ selected, word, all, commits });
  if (
    comparison.selected !== selected ||
    comparison.word !== word ||
    comparison.all !== all ||
    comparison.commits !== commits
  ) {
    setComparison({ selected, word, all, commits });
    setResult(null);
  }
  // biome-ignore lint/correctness/useExhaustiveDependencies: `commits` reruns the comparison after a save or a restore changed what a ref points at, `asked` after a try found no place.
  useEffect(() => {
    if (!ready) return;
    // A quick comparison can overtake a slow one: only the one asked for last is shown.
    let superseded = false;
    const controller = new AbortController();
    void quiltorClient.application.history
      .diff(selected, word, all, controller.signal)
      .then((value) => {
        if (superseded) return;
        setResult({
          diff: value.diff,
          byWord: word && value.mode !== "line",
          rough: value.rough,
          empty: value.diff
            ? ""
            : value.newFiles.length
              ? `${t("newFiles")}:\n${value.newFiles.join("\n")}`
              : t("noChanges"),
        });
      })
      .catch((error) => {
        if (superseded) return;
        setResult({
          diff: "",
          empty: applicationErrorMessage(error),
          busy: isComparisonBusy(error),
        });
      });
    return () => {
      superseded = true;
      controller.abort();
    };
  }, [selected, word, all, t, ready, commits, asked]);

  // Very long texts come back compared by line although words were asked for (T-692).
  const byWord = result?.byWord ?? word;
  const segments = useMemo(
    () => (result?.diff ? parseDiff(result.diff, byWord) : []),
    [result, byWord],
  );
  // Every newly parsed diff starts with its first segments expanded.
  const [openFor, setOpenFor] = useState(segments);
  if (openFor !== segments) {
    setOpenFor(segments);
    setOpen(new Set(segments.length <= 2 ? segments.map((segment) => segment.path) : []));
  }
  const toggle = (path: string) =>
    setOpen((previous) => {
      const next = new Set(previous);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });

  return {
    selected,
    setSelected,
    word,
    setWord,
    all,
    setAll,
    result,
    byWord,
    segments,
    open,
    toggle,
    askAgain: () => {
      setResult(null);
      setAsked(asked + 1);
    },
    fail: (error: unknown) => setResult({ diff: "", empty: applicationErrorMessage(error) }),
  };
}

export function ComparisonView({
  comparison,
}: {
  comparison: ReturnType<typeof useVersionComparison>;
}) {
  const { t } = useI18n();
  const { result, segments, word, byWord, open, toggle, askAgain } = comparison;
  return (
    <div className="diff-view">
      {!result ? (
        <EmptyState headingLevel={3} role="status" size="compact" title={t("loading")} />
      ) : result.busy ? (
        <Alert
          tone="info"
          role="status"
          action={
            <Button size="compact" onClick={askAgain}>
              {t("compareAgain")}
            </Button>
          }
        >
          {result.empty}
        </Alert>
      ) : segments.length === 0 ? (
        <EmptyState headingLevel={3} size="compact" title={result.empty || t("noChanges")} />
      ) : (
        <>
          {word && !byWord && segments.some((segment) => !segment.note) && (
            <p className="diff-note" role="status">
              {t("tooLongForWords")}
            </p>
          )}
          {result.rough && (
            <p className="diff-note" role="status">
              {t("roughComparison")}
            </p>
          )}
          <ul className="diff-summary">
            {segments.map((segment) => (
              <li key={segment.path}>
                <Button
                  className="diff-summary-button"
                  appearance="secondary"
                  size="compact"
                  aria-expanded={open.has(segment.path)}
                  onClick={() => toggle(segment.path)}
                >
                  <span className="diff-summary-content">
                    {kindLabel(segment.kind, t) && (
                      <span className="diff-kind">{kindLabel(segment.kind, t)}</span>
                    )}
                    <span className="diff-summary-title">{segment.title}</span>
                    {!segment.note && (
                      <span className="diff-stat">
                        {t(byWord ? "statWords" : "statLines", {
                          added: segment.added,
                          removed: segment.removed,
                        })}
                        {segment.addedBreaks + segment.removedBreaks > 0 &&
                          `, ${t("statBreaks", {
                            added: segment.addedBreaks,
                            removed: segment.removedBreaks,
                          })}`}
                      </span>
                    )}
                  </span>
                </Button>
              </li>
            ))}
          </ul>
          {segments
            .filter((segment) => open.has(segment.path))
            .map((segment) => (
              <section key={segment.path} className="diff-segment" data-kind={segment.kind}>
                <h3>
                  {kindLabel(segment.kind, t)
                    ? `${kindLabel(segment.kind, t)} · ${segment.title}`
                    : segment.title}
                </h3>
                {segment.note ? (
                  <p className="diff-note">{t(segment.note)}</p>
                ) : (
                  <div className="diff-content">
                    {withOccurrenceKeys(segment.lines).map(({ key, value: line }) =>
                      line === GAP_MARK ? (
                        <div key={key} className="diff-gap">
                          {GAP_MARK}
                        </div>
                      ) : (
                        <div
                          key={key}
                          className={
                            // By words a line has no sign of its own: "- Ja?" is a dialogue.
                            byWord
                              ? ""
                              : line.startsWith("+")
                                ? "diff-add"
                                : line.startsWith("-")
                                  ? "diff-del"
                                  : ""
                          }
                        >
                          {byWord ? markWords(line) : line}
                        </div>
                      ),
                    )}
                  </div>
                )}
              </section>
            ))}
        </>
      )}
    </div>
  );
}

function kindLabel(kind: PathKind, t: Translate): string | null {
  if (kind === "chapter") return t("chapter");
  if (kind === "profile") return t("profile");
  if (kind === "database") return t("database");
  return null;
}

function markWords(line: string) {
  // `s`: a mark may hold a line separator (U+2028) or a carriage return; only \n ends a line here.
  return withOccurrenceKeys(line.split(/(\[-.*?-\]|\{\+.*?\+\})/gs)).map(({ key, value: part }) =>
    part.startsWith("[-") ? (
      <del key={key}>{part.slice(2, -2)}</del>
    ) : part.startsWith("{+") ? (
      <ins key={key}>{part.slice(2, -2)}</ins>
    ) : (
      part
    ),
  );
}

function withOccurrenceKeys(values: string[]) {
  const occurrences = new Map<string, number>();
  return values.map((value) => {
    const occurrence = (occurrences.get(value) ?? 0) + 1;
    occurrences.set(value, occurrence);
    return { key: `${value}\u0000${occurrence}`, value };
  });
}
