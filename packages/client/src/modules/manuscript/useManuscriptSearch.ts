import { type MutableRefObject, useEffect, useMemo, useRef, useState } from "react";
import type { TextSearchTarget } from "../../shared";
import { useLatest } from "../../shared/hooks/useLatest";
import type { ManuscriptEditorHandle } from "./ManuscriptEditor";
import type { Chapter } from "./model";
import {
  type ManuscriptSearchMatch,
  manuscriptSearchMatches,
  type TextSearchOptions,
} from "./search";

interface ManuscriptSearchOptions {
  chapters: Chapter[];
  current?: Chapter;
  targetId?: string;
  targetRequestId?: number;
  textSearch?: TextSearchTarget;
  editor: MutableRefObject<ManuscriptEditorHandle | null>;
  onCurrentId: (id: string) => void;
  /** Changes when the text changes other than by typing: with an undo, for one. */
  epoch?: number;
}

/**
 * The match the author moved to, followed through every edit of its chapter. `body` is the text
 * the range refers to. `moved` is set once an edit shifted or touched the hit: it is then no
 * longer the active one, but its place is still known. `gone` means its chapter left the book.
 */
type SearchAnchor = ManuscriptSearchMatch & { body: string; moved?: boolean; gone?: boolean };

function anchorOf(
  chapters: Chapter[],
  match: ManuscriptSearchMatch | undefined,
): SearchAnchor | null {
  if (!match) return null;
  const body = chapters.find((chapter) => chapter.id === match.chapterId)?.body ?? "";
  return { ...match, body };
}

/** A hit that was replaced, the text it was in, and the epoch the new text came with. */
interface ReplacedHit {
  match: ManuscriptSearchMatch;
  body: string;
  /** Null until the new text is here. */
  epoch: number | undefined | null;
}

/** The unchanged text at the start and at the end; what lies between is the edit. */
function editSpan(before: string, after: string) {
  const limit = Math.min(before.length, after.length);
  let prefix = 0;
  while (prefix < limit && before[prefix] === after[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < limit - prefix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  return { prefix, suffix };
}

/**
 * Carries the anchor over one change of its chapter's text. Returns the same object when nothing
 * changed, which is what keeps the render-time update from looping. An edit past the hit leaves
 * it alone; one above shifts it; one that touches it widens it to the span the edit covers, so
 * Next and Previous continue from where the hit was.
 */
function followAnchor(chapters: Chapter[], anchor: SearchAnchor): SearchAnchor {
  const after = chapters.find((chapter) => chapter.id === anchor.chapterId)?.body;
  if (after === undefined) return anchor.gone ? anchor : { ...anchor, gone: true };
  if (after === anchor.body) return anchor;
  const before = anchor.body;
  const { prefix, suffix } = editSpan(before, after);
  const delta = after.length - before.length;
  const editEnd = before.length - suffix;
  if (anchor.to <= prefix) return { ...anchor, body: after };
  if (anchor.from >= editEnd) {
    return {
      ...anchor,
      body: after,
      from: anchor.from + delta,
      to: anchor.to + delta,
      moved: true,
    };
  }
  return {
    ...anchor,
    body: after,
    from: Math.min(anchor.from, prefix),
    to: Math.max(anchor.to, editEnd) + delta,
    moved: true,
  };
}

/** The index of the match after (offset > 0) or before the anchor's place, or null at the end. */
function indexBeside(
  chapters: Chapter[],
  matches: ManuscriptSearchMatch[],
  anchor: SearchAnchor,
  offset: number,
) {
  const order = (match: ManuscriptSearchMatch) =>
    chapters.findIndex((chapter) => chapter.id === match.chapterId);
  const anchorChapter = order(anchor);
  const isAfter = (match: ManuscriptSearchMatch) =>
    order(match) > anchorChapter || (order(match) === anchorChapter && match.from >= anchor.to);
  const isBefore = (match: ManuscriptSearchMatch) =>
    order(match) < anchorChapter || (order(match) === anchorChapter && match.to <= anchor.from);
  if (offset < 0) {
    for (let index = matches.length - 1; index >= 0; index -= 1) {
      if (isBefore(matches[index])) return index;
    }
    return null;
  }
  const index = matches.findIndex(isAfter);
  return index < 0 ? null : index;
}

export function useManuscriptSearch({
  chapters,
  current,
  targetId,
  targetRequestId,
  textSearch,
  editor,
  onCurrentId,
  epoch,
}: ManuscriptSearchOptions) {
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  // The replace bar searches exactly what is typed into it; the search from the palette, which
  // only shows its hits here, cuts the blanks off and knows no options.
  const [replacing, setReplacing] = useState(false);
  const [options, setOptions] = useState<TextSearchOptions>({ matchCase: false, wholeWord: false });
  /** Counts the times the bar was asked for; each time its search field takes the focus. */
  const [opened, setOpened] = useState(0);
  // Read only, and only by the target effects below, which must not re-run when these change.
  const latestChaptersRef = useLatest(chapters);
  const onCurrentIdRef = useLatest(onCurrentId);
  const latestCurrentIdRef = useLatest(current?.id);
  const matches = useMemo(
    () =>
      manuscriptSearchMatches(chapters, query, replacing ? { ...options, exact: true } : undefined),
    [chapters, query, replacing, options],
  );
  // The active match stays inside the results when they shrink. Adjusted during render, so a
  // result list is never painted with an index past its end.
  const lastMatchIndex = Math.max(0, matches.length - 1);
  if (query && activeIndex > lastMatchIndex) setActiveIndex(lastMatchIndex);
  // The match the author last moved to (Next, Previous, a requested hit). An edit that removes
  // or moves it leaves nothing active, instead of handing the highlight and the view to
  // whichever occurrence slid into its slot: that jumped away while the author was still typing.
  const [anchor, setAnchor] = useState<SearchAnchor | null>(null);
  // One step per change of the chapter's text, so that several edits between two key presses of
  // Next are each applied to the hit's place instead of being read as one span.
  const followed = anchor && followAnchor(chapters, anchor);
  if (anchor && followed !== anchor) setAnchor(followed);
  // The hit after a replaced one, once the new text is here. Within the chapter only: the page
  // does not turn by itself.
  const [replacedHit, setReplacedHit] = useState<SearchAnchor | null>(null);
  if (replacedHit) {
    const body = chapters.find((chapter) => chapter.id === replacedHit.chapterId)?.body;
    if (body !== replacedHit.body) {
      setReplacedHit(null);
      const next = matches.findIndex(
        (match) => match.chapterId === replacedHit.chapterId && match.from >= replacedHit.to,
      );
      if (next >= 0) setActiveIndex(next);
      setAnchor(
        next >= 0
          ? anchorOf(chapters, matches[next])
          : { ...replacedHit, body: body ?? "", moved: true, gone: body === undefined },
      );
    }
  }
  // The hits replaced one by one, the newest last. An undo brings the text back in which such a
  // hit was found, and with it the hit: the author goes on from there. Typing the old word again
  // is no undo.
  const [replacedHits, setReplacedHits] = useState<ReplacedHit[]>([]);
  const newest = replacedHits.at(-1);
  if (newest && newest.epoch !== epoch) {
    const { match, epoch: replacedIn } = newest;
    const body = chapters.find((chapter) => chapter.id === match.chapterId)?.body;
    if (replacedIn === null) {
      if (body !== newest.body)
        setReplacedHits([...replacedHits.slice(0, -1), { ...newest, epoch }]);
    } else if (body === newest.body) {
      setReplacedHits(replacedHits.slice(0, -1));
      const undone = matches.findIndex(
        ({ chapterId, from, to }) =>
          chapterId === match.chapterId && from === match.from && to === match.to,
      );
      if (undone >= 0) {
        setActiveIndex(undone);
        setAnchor(anchorOf(chapters, matches[undone]));
      }
    }
  }
  const indexed = matches[activeIndex] ?? null;
  const activeMatch =
    indexed &&
    anchor &&
    !anchor.moved &&
    !anchor.gone &&
    indexed.chapterId === anchor.chapterId &&
    indexed.from === anchor.from &&
    indexed.to === anchor.to
      ? indexed
      : null;
  const currentMatches = useMemo(
    () => matches.filter((match) => match.chapterId === current?.id),
    [matches, current?.id],
  );

  const firstTargetRun = useRef(true);
  useEffect(() => {
    void targetRequestId;
    const isFirstRun = firstTargetRun.current;
    firstTargetRun.current = false;
    if (targetId && latestChaptersRef.current.some((chapter) => chapter.id === targetId)) {
      // A target that is already set when the workspace mounts moves away from the chapter
      // that was just loaded; T-69 traces it as a candidate for an unexpected chapter switch.
      if (isFirstRun && latestCurrentIdRef.current && latestCurrentIdRef.current !== targetId) {
        console.warn("[quiltor] chapter switched after load", {
          from: latestCurrentIdRef.current,
          to: targetId,
          at: new Date().toISOString(),
        });
      }
      onCurrentIdRef.current(targetId);
    }
  }, [targetId, targetRequestId]);

  // A requested text search (a world backlink, a search hit) becomes the query and the active
  // match. Handled during render, keyed on the request's values rather than on the object's
  // identity: a parent that rebuilds the object each render would otherwise reset what the
  // author has typed into the search field on every keystroke.
  const requestedQuery = textSearch?.query.trim() ?? "";
  const requestKey =
    requestedQuery && targetId && textSearch
      ? `${targetRequestId ?? ""}\u0000${targetId}\u0000${requestedQuery}\u0000${textSearch.from}\u0000${textSearch.to}`
      : "";
  const [appliedRequestKey, setAppliedRequestKey] = useState("");
  if (requestKey !== appliedRequestKey) {
    setAppliedRequestKey(requestKey);
    if (requestKey && textSearch) {
      const requestedMatches = manuscriptSearchMatches(chapters, requestedQuery);
      const requested = requestedMatches.findIndex(
        (match) =>
          match.chapterId === targetId &&
          match.from === textSearch.from &&
          match.to === textSearch.to,
      );
      const index = requested >= 0 ? requested : 0;
      setReplacing(false);
      setQuery(requestedQuery);
      setActiveIndex(index);
      setAnchor(anchorOf(chapters, requestedMatches[index]));
    }
  }
  // Opening the requested chapter reaches the owner, which a render must not do.
  useEffect(() => {
    void targetRequestId;
    if (!requestKey || !targetId) return;
    if (latestChaptersRef.current.some((chapter) => chapter.id === targetId)) {
      onCurrentIdRef.current(targetId);
    }
  }, [requestKey, targetId, targetRequestId]);

  // Keyed on the range, not on the match object: every edit builds new match objects, and an
  // effect that followed them would scroll back to the hit on each keystroke.
  const activeChapterId = activeMatch?.chapterId;
  const activeFrom = activeMatch?.from;
  const activeTo = activeMatch?.to;
  useEffect(() => {
    if (activeChapterId === undefined || activeFrom === undefined || activeTo === undefined) return;
    if (activeChapterId !== current?.id) return;
    const frame = requestAnimationFrame(() => {
      // The replace bar keeps the focus: the next key replaces or goes on.
      if (replacing) editor.current?.reveal(activeFrom, activeTo, false);
      else editor.current?.reveal(activeFrom, activeTo);
    });
    return () => cancelAnimationFrame(frame);
  }, [activeChapterId, activeFrom, activeTo, current?.id, editor, replacing]);

  /** The caret as a place to search from. */
  const caret = (): SearchAnchor | null => {
    const position = editor.current?.getPosition();
    if (!position || !current) return null;
    const at = Math.min(position.anchor, position.head);
    return { chapterId: current.id, from: at, to: at, body: current.body };
  };

  const navigate = (offset: number) => {
    if (!matches.length) return;
    // Next and previous of the bar go on in the chapter the author has open, not from a hit of
    // the one left behind.
    const left = replacing && followed?.chapterId !== current?.id;
    const place = followed && !followed.gone && !left ? followed : replacing ? caret() : null;
    let next: number;
    if (activeMatch && !left) {
      next = (activeIndex + offset + matches.length) % matches.length;
    } else if (!place) {
      // Nothing to continue from (no hit was ever active, or its chapter left the book): the
      // occurrence in the active slot is the next one; the one before it is previous.
      next = (activeIndex + (offset < 0 ? offset : 0) + matches.length) % matches.length;
    } else {
      // The hit was edited or moved. Its place is followed through the edits, not read from the
      // active slot: an edit above shifts it without removing it, and the slot then still holds
      // the hit the author just left.
      next = indexBeside(chapters, matches, place, offset) ?? (offset < 0 ? matches.length - 1 : 0);
    }
    setActiveIndex(next);
    setAnchor(anchorOf(chapters, matches[next]));
    onCurrentId(matches[next].chapterId);
  };

  /** Another search: nothing is active until the author goes on from the caret. */
  const restart = (nextQuery: string) => {
    setQuery(nextQuery);
    setActiveIndex(0);
    setAnchor(null);
    setReplacedHits([]);
  };
  const reset = () => {
    restart("");
    setReplacing(false);
  };
  const close = () => {
    reset();
    editor.current?.focus();
  };

  return {
    query,
    replacing,
    options,
    opened,
    activeIndex,
    matches,
    activeMatch,
    currentMatches,
    navigate,
    close,
    reset,
    changeQuery: restart,
    changeOptions: (next: TextSearchOptions) => {
      setOptions(next);
      restart(query);
    },
    /** Opens the replace bar, or gives it the focus again. A selected text is searched for. */
    openReplace: (selected?: string) => {
      setReplacing(true);
      setOpened((count) => count + 1);
      if (selected && !selected.includes("\n")) restart(selected);
    },
    /** To be called with a replacement of `match`: the search goes on behind the new words. */
    replaced: (match: ManuscriptSearchMatch, replacement: string) => {
      const replacedAnchor = anchorOf(chapters, match);
      if (!replacedAnchor) return;
      setReplacedHit({ ...replacedAnchor, to: match.from + replacement.length });
      setReplacedHits((hits) => [...hits, { match, body: replacedAnchor.body, epoch: null }]);
    },
  };
}
