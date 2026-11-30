import { type MutableRefObject, useEffect, useMemo, useRef, useState } from "react";
import type { TextSearchTarget } from "../../shared";
import { useLatest } from "../../shared/hooks/useLatest";
import type { ManuscriptEditorHandle } from "./ManuscriptEditor";
import type { Chapter } from "./model";
import { type ManuscriptSearchMatch, manuscriptSearchMatches } from "./search";

interface ManuscriptSearchOptions {
  chapters: Chapter[];
  current?: Chapter;
  targetId?: string;
  targetRequestId?: number;
  textSearch?: TextSearchTarget;
  editor: MutableRefObject<ManuscriptEditorHandle | null>;
  onCurrentId: (id: string) => void;
}

/** The match the author moved to, with the chapter text it was found in. */
type SearchAnchor = ManuscriptSearchMatch & { body: string };

function anchorOf(chapters: Chapter[], match: ManuscriptSearchMatch | undefined) {
  if (!match) return null;
  const body = chapters.find((chapter) => chapter.id === match.chapterId)?.body ?? "";
  return { ...match, body };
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

/** An edit at or below the anchor's end leaves its range where it was. */
function anchorInPlace(chapters: Chapter[], anchor: SearchAnchor) {
  const after = chapters.find((chapter) => chapter.id === anchor.chapterId)?.body;
  if (after === undefined) return false;
  if (after === anchor.body) return true;
  return anchor.to <= editSpan(anchor.body, after).prefix;
}

/**
 * Where an anchor that no longer matches sits in the current text, as the index of the match to
 * move to. The edit is found as the span between the common prefix and suffix of the old and new
 * text. A hit entirely before or after it survived (shifted by the length change), so Next goes
 * past it and Previous before it; a hit the edit touched is gone, so Next goes to the first match
 * after the edit and Previous to the last one before it.
 */
function indexAfterEdit(
  chapters: Chapter[],
  matches: ManuscriptSearchMatch[],
  anchor: SearchAnchor,
  offset: number,
) {
  const anchorChapter = chapters.findIndex((chapter) => chapter.id === anchor.chapterId);
  if (anchorChapter < 0) return null;
  const before = anchor.body;
  const after = chapters[anchorChapter].body;
  const { prefix, suffix } = editSpan(before, after);
  const delta = after.length - before.length;
  let from: number;
  let to: number;
  if (anchor.to <= prefix) {
    from = anchor.from;
    to = anchor.to;
  } else if (anchor.from >= before.length - suffix) {
    from = anchor.from + delta;
    to = anchor.to + delta;
  } else {
    // Touched by the edit: the span that replaced it stands in for the hit.
    from = prefix;
    to = after.length - suffix;
  }
  const order = (match: ManuscriptSearchMatch) =>
    chapters.findIndex((chapter) => chapter.id === match.chapterId);
  const isAfter = (match: ManuscriptSearchMatch) =>
    order(match) > anchorChapter || (order(match) === anchorChapter && match.from >= to);
  const isBefore = (match: ManuscriptSearchMatch) =>
    order(match) < anchorChapter || (order(match) === anchorChapter && match.to <= from);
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
}: ManuscriptSearchOptions) {
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  // Read only, and only by the target effects below, which must not re-run when these change.
  const latestChaptersRef = useLatest(chapters);
  const onCurrentIdRef = useLatest(onCurrentId);
  const latestCurrentIdRef = useLatest(current?.id);
  const matches = useMemo(() => manuscriptSearchMatches(chapters, query), [chapters, query]);
  // The active match stays inside the results when they shrink. Adjusted during render, so a
  // result list is never painted with an index past its end.
  const lastMatchIndex = Math.max(0, matches.length - 1);
  if (query && activeIndex > lastMatchIndex) setActiveIndex(lastMatchIndex);
  // The match the author last moved to (Next, Previous, a requested hit). An edit that removes
  // or moves it leaves nothing active, instead of handing the highlight and the view to
  // whichever occurrence slid into its slot: that jumped away while the author was still typing.
  const [anchor, setAnchor] = useState<SearchAnchor | null>(null);
  const indexed = matches[activeIndex] ?? null;
  const activeMatch =
    indexed &&
    anchor &&
    anchorInPlace(chapters, anchor) &&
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
    const frame = requestAnimationFrame(() => editor.current?.reveal(activeFrom, activeTo));
    return () => cancelAnimationFrame(frame);
  }, [activeChapterId, activeFrom, activeTo, current?.id, editor]);

  const navigate = (offset: number) => {
    if (!matches.length) return;
    let next: number;
    if (activeMatch || !anchor) {
      next = (activeIndex + offset + matches.length) % matches.length;
    } else {
      // The hit was edited or moved. Where it is now is worked out from the chapter's text, not
      // from the active slot: an edit above shifts it without removing it, and the slot then
      // still holds the hit the author just left.
      const found = indexAfterEdit(chapters, matches, anchor, offset);
      next = found ?? (offset < 0 ? matches.length - 1 : 0);
    }
    setActiveIndex(next);
    setAnchor(anchorOf(chapters, matches[next]));
    onCurrentId(matches[next].chapterId);
  };

  const close = () => {
    setQuery("");
    setActiveIndex(0);
    setAnchor(null);
    editor.current?.focus();
  };

  return {
    query,
    activeIndex,
    matches,
    activeMatch,
    currentMatches,
    navigate,
    close,
  };
}
