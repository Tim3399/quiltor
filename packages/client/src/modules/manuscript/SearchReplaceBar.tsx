import { ChevronLeft, ChevronRight, X } from "lucide-react";
import {
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
  useEffect,
  useRef,
  useState,
} from "react";
import { Button, Checkbox, IconButton, TextField } from "../../design";
import { useI18n } from "../../i18n";
import { hasOuterBlank, type TextSearchOptions } from "./search";
import type { ReplaceOutcome } from "./useManuscriptReplace";
import "./SearchReplaceBar.css";

export interface SearchReplaceBarProps {
  query: string;
  chapterId?: string;
  options: TextSearchOptions;
  /** Changes each time the bar is asked for: its search field takes the focus. */
  opened: number;
  current: number;
  total: number;
  /** The active hit is a place linked to an element. */
  activeLinked: boolean;
  /** The hits of the chapter that "replace all" takes, and those that are linked. */
  freeCount: number;
  linkedCount: number;
  outcome: ReplaceOutcome | null;
  onQuery: (query: string) => void;
  onOptions: (options: TextSearchOptions) => void;
  onNavigate: (offset: number) => void;
  onReplace: (replacement: string) => void;
  onReplaceAll: (replacement: string, includeLinked: boolean) => void;
  /** Shows the hits of all chapters before anything is replaced. */
  onReplaceInBook: (replacement: string) => void;
  /** Only while the last replacement is the newest step of the manuscript. */
  onUndo?: () => void;
  onRedo?: () => void;
  onClose: () => void;
}

/** Search and replace in the open chapter (T-204), at the place of the search results. */
export function SearchReplaceBar({
  query,
  chapterId,
  options,
  opened,
  current,
  total,
  activeLinked,
  freeCount,
  linkedCount,
  outcome,
  onQuery,
  onOptions,
  onNavigate,
  onReplace,
  onReplaceAll,
  onReplaceInBook,
  onUndo,
  onRedo,
  onClose,
}: SearchReplaceBarProps) {
  const { t } = useI18n();
  const searchField = useRef<HTMLInputElement>(null);
  const replaceField = useRef<HTMLInputElement>(null);
  const [replacement, setReplacement] = useState("");
  // The fields as they were at the last replacement: what was typed since is undone first.
  const [settled, setSettled] = useState({ query, replacement: "", opened });
  if (settled.opened !== opened) setSettled({ query, replacement, opened });
  // Ticked for one search in one chapter; the next one starts without the linked places again.
  const [linkedFor, setLinkedFor] = useState<{ query: string; chapterId?: string } | null>(null);
  if (linkedFor && (linkedFor.query !== query || linkedFor.chapterId !== chapterId))
    setLinkedFor(null);
  const includeLinked = linkedFor !== null && linkedCount > 0;
  const count = includeLinked ? freeCount + linkedCount : freeCount;
  const blank = hasOuterBlank(query);

  useEffect(() => {
    void opened;
    searchField.current?.focus();
    searchField.current?.select();
  }, [opened]);

  // A button that has nothing left to replace is disabled and would take the focus along to the
  // page, where Escape and undo are no longer those of the bar. A finger needs neither, and the
  // field would open the keyboard over the text. A press that only went to a hit is still
  // remembered here: the author may write in the text by now.
  const pressed = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    void outcome;
    const button = pressed.current;
    pressed.current = null;
    const { activeElement, body } = document;
    if (button?.disabled && (activeElement === button || activeElement === body))
      searchField.current?.focus();
  }, [outcome]);
  const press = ({ currentTarget, nativeEvent }: MouseEvent<HTMLButtonElement>) => {
    const touched = (nativeEvent as PointerEvent).pointerType === "touch";
    pressed.current = touched ? null : currentTarget;
  };

  // The keyboard of a phone covers the window without making it smaller, so no unit of CSS
  // knows how much of it is left.
  const [visibleHeight, setVisibleHeight] = useState(() => window.visualViewport?.height);
  useEffect(() => {
    const { visualViewport } = window;
    if (!visualViewport) return;
    const measure = () => setVisibleHeight(visualViewport.height);
    visualViewport.addEventListener("resize", measure);
    return () => visualViewport.removeEventListener("resize", measure);
  }, []);

  const replace = (act: () => void) => {
    setSettled({ query, replacement, opened });
    act();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.nativeEvent.isComposing) return;
    const { target } = event;
    if (event.key === "Escape") {
      // Not the focus mode as well.
      event.stopPropagation();
      event.preventDefault();
      onClose();
    } else if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "z") {
      const typed =
        (target === searchField.current && query !== settled.query) ||
        (target === replaceField.current && replacement !== settled.replacement);
      if (typed) return;
      event.stopPropagation();
      event.preventDefault();
      if (event.shiftKey) onRedo?.();
      else onUndo?.();
    } else if (event.key === "Enter" && target === searchField.current) {
      event.preventDefault();
      onNavigate(event.shiftKey ? -1 : 1);
    } else if (event.key === "Enter" && target === replaceField.current) {
      event.preventDefault();
      replace(() => onReplace(replacement));
    }
  };

  return (
    <search
      style={
        visibleHeight === undefined
          ? undefined
          : ({ "--visible-height": `${visibleHeight}px` } as CSSProperties)
      }
      className="text-search-navigation text-replace-bar"
      aria-label={t("searchAndReplace")}
      onKeyDown={onKeyDown}
    >
      <div className="text-replace-bar__fields">
        <TextField
          ref={searchField}
          fieldClassName="text-replace-bar__field"
          label={t("searchFor")}
          value={query}
          autoComplete="off"
          onChange={(event) => onQuery(event.target.value)}
        />
        <TextField
          ref={replaceField}
          fieldClassName="text-replace-bar__field"
          label={t("replaceWith")}
          value={replacement}
          autoComplete="off"
          onChange={(event) => setReplacement(event.target.value)}
        />
        <IconButton
          className="text-replace-bar__close"
          label={t("closeTextSearch")}
          icon={<X />}
          onClick={onClose}
        />
      </div>
      <div className="text-replace-bar__options">
        <Checkbox
          label={t("matchCase")}
          checked={options.matchCase}
          onChange={(event) => onOptions({ ...options, matchCase: event.target.checked })}
        />
        <Checkbox
          label={t("wholeWord")}
          checked={options.wholeWord && !blank}
          disabled={blank}
          hint={blank ? t("wholeWordBlank") : undefined}
          onChange={(event) => onOptions({ ...options, wholeWord: event.target.checked })}
        />
        {linkedCount > 0 && (
          <Checkbox
            label={t("replaceLinked", { n: linkedCount })}
            checked={includeLinked}
            onChange={(event) => setLinkedFor(event.target.checked ? { query, chapterId } : null)}
          />
        )}
      </div>
      <div className="text-replace-bar__actions">
        <span role="status" aria-live="polite">
          {t("searchResultPosition", { current, total })}
        </span>
        <IconButton
          label={t("previousSearchResult")}
          icon={<ChevronLeft />}
          disabled={!total}
          onClick={() => onNavigate(-1)}
        />
        <IconButton
          label={t("nextSearchResult")}
          icon={<ChevronRight />}
          disabled={!total}
          onClick={() => onNavigate(1)}
        />
        <Button
          appearance="secondary"
          size="compact"
          disabled={!total}
          onClick={(event) => {
            press(event);
            replace(() => onReplace(replacement));
          }}
        >
          {t("replaceOne")}
        </Button>
        <Button
          appearance="secondary"
          size="compact"
          disabled={!count}
          onClick={(event) => {
            press(event);
            replace(() => onReplaceAll(replacement, includeLinked));
          }}
        >
          {t("replaceAllInChapter", { n: count })}
        </Button>
        <Button
          appearance="secondary"
          size="compact"
          disabled={!total}
          onClick={() => {
            setSettled({ query, replacement, opened });
            onReplaceInBook(replacement);
          }}
        >
          {t("replaceInBook")}
        </Button>
      </div>
      {activeLinked && <p>{t("replaceLinkGoes")}</p>}
      <div className="text-replace-bar__outcome">
        <span role="status" aria-live="polite">
          {outcome &&
            [
              t("replacedCount", { n: outcome.replaced }),
              outcome.skipped > 0 && t("replaceSkipped", { n: outcome.skipped }),
              outcome.leftOut.length > 0 &&
                t("replaceLeftOut", {
                  titles: outcome.leftOut.map((title) => title || t("untitled")).join(", "),
                }),
              outcome.heldBefore && t("replaceHeldBefore"),
            ]
              .filter(Boolean)
              .join(" ")}
        </span>
        {onUndo && (
          <Button
            appearance="ghost"
            size="compact"
            onClick={() => {
              onUndo();
              // The button goes with this step.
              searchField.current?.focus();
            }}
          >
            {t("undoReplace")}
          </Button>
        )}
      </div>
    </search>
  );
}
