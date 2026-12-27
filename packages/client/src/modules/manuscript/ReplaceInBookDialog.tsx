import { memo, useCallback, useMemo, useState } from "react";
import { Alert, Button, Checkbox, Dialog } from "../../design";
import { useI18n } from "../../i18n";
import { applicationErrorMessage } from "../../platform";
import type { FigureNode } from "../story-world";
import {
  type BookHit,
  bookHits,
  type ChapterHits,
  chosenReplacements,
  hitContext,
  isElementName,
} from "./bookHits";
import type { Manuscript } from "./model";
import type { ChapterReplacement } from "./replace";
import type { TextSearchOptions } from "./search";
import "./ReplaceInBookDialog.css";

/** Enough to recognise the words by; the server cuts a longer name anyway. */
const inName = (words: string) => {
  const characters = Array.from(words);
  return characters.length > 40 ? `${characters.slice(0, 40).join("")}…` : words;
};

// Kept from rendering again: a book may have thousands of hits, and a tick changes one.
const Hit = memo(function Hit({
  body,
  hit,
  replacement,
  chosen,
  disabled,
  onChoose,
}: {
  body: string;
  hit: BookHit;
  replacement: string;
  chosen: boolean;
  disabled: boolean;
  onChoose: (key: string, chosen: boolean) => void;
}) {
  const { t } = useI18n();
  const { before, after } = hitContext(body, hit);
  return (
    <li>
      <Checkbox
        label={
          <>
            {before}
            <del>{hit.text}</del>
            {replacement && (
              <>
                {" → "}
                <ins>{replacement}</ins>
              </>
            )}
            {after}
          </>
        }
        description={hit.linked ? t("replaceHitLinked") : undefined}
        checked={chosen}
        disabled={disabled}
        onChange={(event) => onChoose(hit.key, event.target.checked)}
      />
    </li>
  );
});

const keysOf = (list: ChapterHits[], linked: boolean) =>
  list.flatMap(({ hits }) => hits.filter((hit) => hit.linked === linked).map(({ key }) => key));

/**
 * All hits of the book with the text before and after (T-204). Nothing is replaced before the
 * present state is kept as a version.
 */
export function ReplaceInBookDialog({
  manuscript,
  nodes,
  query,
  options,
  replacement,
  onKeep,
  onReplace,
  onClose,
}: {
  manuscript: Manuscript;
  nodes: FigureNode[];
  query: string;
  options: TextSearchOptions;
  replacement: string;
  /**
   * Saves and keeps the present state as a version of this name; false when it is one already,
   * under a name of its own. Missing where no versions are kept.
   */
  onKeep?: (name: string) => Promise<boolean>;
  onReplace: (places: ChapterReplacement[], heldBefore: boolean) => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  // The list the author decides on. A chapter that changes behind the dialog is left out later.
  const [list] = useState(() => bookHits(manuscript, query, options));
  const linkedKeys = useMemo(() => keysOf(list, true), [list]);
  const [chosen, setChosen] = useState<ReadonlySet<string>>(() => new Set(keysOf(list, false)));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const choose = useCallback(
    (keys: string[], take: boolean) =>
      setChosen((latest) => {
        const next = new Set(latest);
        for (const key of keys) {
          if (take) next.add(key);
          else next.delete(key);
        }
        return next;
      }),
    [],
  );
  const chooseOne = useCallback((key: string, take: boolean) => choose([key], take), [choose]);

  const versionName = t("replaceVersionName", {
    query: inName(query),
    replacement: inName(replacement),
  });
  const replace = async () => {
    setBusy(true);
    setError("");
    let created = true;
    try {
      if (onKeep) created = await onKeep(versionName);
    } catch (reason) {
      setError(`${t("replaceNotKept")} ${applicationErrorMessage(reason)}`);
      setBusy(false);
      return;
    }
    onReplace(chosenReplacements(list, chosen), !created);
  };

  return (
    <Dialog
      title={t("replaceInBookTitle")}
      closeLabel={t("closeDialog")}
      onClose={onClose}
      closeDisabled={busy}
      size="wide"
      footer={
        <>
          <Button appearance="secondary" disabled={busy} onClick={onClose}>
            {t("cancel")}
          </Button>
          <Button
            appearance="primary"
            loading={busy}
            disabled={!chosen.size}
            onClick={() => void replace()}
          >
            {t("replaceChosen", { n: chosen.size })}
          </Button>
        </>
      }
    >
      <div className="replace-in-book">
        <p>
          <strong>
            {replacement
              ? t("replaceInBookPair", { query, replacement })
              : t("replaceInBookDelete", { query })}
          </strong>{" "}
          {t("replaceInBookScope")}
        </p>
        <p>
          {onKeep ? t("replaceInBookWayBack", { name: versionName }) : t("replaceInBookNoVersion")}
        </p>
        {isElementName(nodes, query) && (
          <Alert role="status">{t("replaceInBookElement", { query: query.trim() })}</Alert>
        )}
        {error && <Alert tone="danger">{error}</Alert>}
        <p role="status">
          {t("replaceInBookCount", {
            n: list.reduce((sum, { hits }) => sum + hits.length, 0),
            chapters: list.length,
            chosen: chosen.size,
          })}
        </p>
        {linkedKeys.length > 0 && (
          <Checkbox
            label={t("replaceLinked", { n: linkedKeys.length })}
            checked={linkedKeys.every((key) => chosen.has(key))}
            disabled={busy}
            onChange={(event) => choose(linkedKeys, event.target.checked)}
          />
        )}
        {list.map(({ chapter, setAside, hits }) => (
          <section key={chapter.id} className="replace-in-book__chapter">
            <h3>
              {chapter.title || t("untitled")}
              {setAside && <small> · {t("chapterSetAside")}</small>}
            </h3>
            <ul>
              {hits.map((hit) => (
                <Hit
                  key={hit.key}
                  body={chapter.body}
                  hit={hit}
                  replacement={replacement}
                  chosen={chosen.has(hit.key)}
                  disabled={busy}
                  onChoose={chooseOne}
                />
              ))}
            </ul>
          </section>
        ))}
      </div>
    </Dialog>
  );
}
