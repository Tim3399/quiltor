import { Clock3, Pause, Play, Plus, Trash2 } from "lucide-react";
import { type Ref, useEffect, useRef, useState } from "react";
import { Button, IconButton, ScrollArea, TextField } from "../../../design";
import { useI18n } from "../../../i18n";
import { NoteEditor, noteFocusCopy } from "../../notes";
import type { TimelineMoment } from "../model";
import { formatMomentDate } from "./date";
import "./TimelineStrip.css";

export type TimelineStripProps = {
  timeline: TimelineMoment[];
  activeId: string | null;
  playing: boolean;
  onPlay: () => void;
  onSelect: (id: string | null) => void;
  onAdd: (title: string, date?: string) => void;
  onPatch: (id: string, patch: Partial<TimelineMoment>) => void;
  onDelete: (moment: TimelineMoment) => void;
  /** Set when the active moment must not be deleted; shown next to the disabled action. */
  deleteBlockedReason?: string;
  /** The strip's root, measured by the workspace to keep the graph below it still. */
  rootRef?: Ref<HTMLElement>;
};

/** The stylesheet's phone layout hides the new-moment row while a moment is chosen. */
function isPacked(row: HTMLElement | null) {
  return !!row && getComputedStyle(row).display === "none";
}

function isLandscape() {
  return window.innerWidth > window.innerHeight;
}

/**
 * Where a chosen moment's details are to stand: if the whole strip fits its row, at its top, so
 * heading and track stay in view (the phone layout aims at this). If it does not -- the strip is
 * capped at 40% of the stage and scrolls inside, a touch screen shows no scrollbar -- bring the
 * details in, as before T-409 (F-328-7). The strip's own measure decides, not the window's width.
 */
function settleDetails(details: HTMLElement | null) {
  const strip = details?.parentElement;
  if (!details || !strip) return;
  if (strip.scrollHeight <= strip.clientHeight + 1) strip.scrollTo?.({ top: 0 });
  else details.scrollIntoView?.({ block: "nearest" });
}

/** The chosen moment's own button: the nearest place for a focus that lost its field. */
function focusMoment(track: HTMLElement | null, id: string) {
  track
    ?.querySelector<HTMLElement>(`[data-timeline-moment-id="${CSS.escape(id)}"] button`)
    ?.focus();
}

export function TimelineStrip({
  timeline,
  activeId,
  playing,
  onPlay,
  onSelect,
  onAdd,
  onPatch,
  onDelete,
  deleteBlockedReason,
  rootRef,
}: TimelineStripProps) {
  const { locale, t } = useI18n();
  const [draft, setDraft] = useState("");
  const [draftDate, setDraftDate] = useState("");
  const trackRef = useRef<HTMLDivElement>(null);
  const detailsRef = useRef<HTMLDivElement>(null);
  const addRef = useRef<HTMLDivElement>(null);
  const add = () => {
    const title = draft.trim();
    if (!title) return;
    onAdd(title, draftDate || undefined);
    setDraft("");
    setDraftDate("");
  };
  const active = timeline.find((moment) => moment.id === activeId);

  useEffect(() => {
    if (!playing || !activeId) return;
    const activeMoment = Array.from(
      trackRef.current?.querySelectorAll<HTMLElement>("[data-timeline-moment-id]") ?? [],
    ).find((element) => element.dataset.timelineMomentId === activeId);
    const reducedMotion =
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    activeMoment?.scrollIntoView?.({
      behavior: reducedMotion ? "auto" : "smooth",
      block: "nearest",
      inline: "center",
    });
  }, [activeId, playing]);

  // The new-moment row steps aside at hand width while a moment is chosen, and the details are
  // packed so that heading, track and details fit the strip together (F-328-8). That is the
  // stylesheet's decision (TimelineStrip.css, max-width 640px); the row being hidden is how this
  // code learns of it, so the width is named only there. Whether it really all fits is measured,
  // not read off the width (F-409-5).
  useEffect(() => {
    if (playing || !activeId) return;
    settleDetails(detailsRef.current);
    // A field in the hidden row that had the focus would drop it to the page.
    if (isPacked(addRef.current) && addRef.current?.contains(document.activeElement)) {
      focusMoment(trackRef.current, activeId);
    }
  }, [activeId, playing]);

  // Turning the phone: the same as a fresh choice in the new size (F-409-5). A turn is told from
  // an on-screen keyboard shrinking the window by the window staying in its orientation, and the
  // focus is handed on only if it lies in the new-moment row now, at the turn (F-409-3, F-409-6).
  const landscape = useRef(isLandscape());
  // Whether the focus lies in the row. A focus that the author gave up while the row was shown
  // (a tap on the map, the keyboard closed) is not in it; one that the turn took off the hidden
  // field is -- the layout already hides the row when the browser lets go of the focus.
  const focusWasInRow = useRef(false);
  useEffect(() => {
    const onFocusIn = (event: FocusEvent) => {
      focusWasInRow.current = !!addRef.current?.contains(event.target as Node);
    };
    const onFocusOut = (event: FocusEvent) => {
      if (addRef.current?.contains(event.target as Node) && !isPacked(addRef.current)) {
        focusWasInRow.current = false;
      }
    };
    document.addEventListener("focusin", onFocusIn);
    document.addEventListener("focusout", onFocusOut);
    return () => {
      document.removeEventListener("focusin", onFocusIn);
      document.removeEventListener("focusout", onFocusOut);
    };
  }, []);
  useEffect(() => {
    const onResize = () => {
      const turned = isLandscape() !== landscape.current;
      landscape.current = isLandscape();
      const focusInRow = focusWasInRow.current;
      requestAnimationFrame(() => {
        if (!activeId || playing) return;
        if (turned) settleDetails(detailsRef.current);
        if (focusInRow && isPacked(addRef.current)) {
          // The browser takes the focus off the hidden field only after this frame; either way
          // it is the chosen moment's button that is left to take it.
          const now = document.activeElement;
          if (!now || now === document.body || addRef.current?.contains(now)) {
            focusMoment(trackRef.current, activeId);
          }
        }
      });
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [activeId, playing]);

  return (
    <section
      ref={rootRef}
      className={`timeline-strip ${playing ? "is-playing" : ""} ${active ? "has-moment" : ""}`}
      aria-label={t("timelineStripLabel")}
    >
      <div className="timeline-heading">
        <Clock3 />
        <span>{t("timeToggle")}</span>
        <IconButton
          className="timeline-heading-action timeline-play"
          disabled={!timeline.length}
          label={playing ? t("pauseTimeTravel") : t("playTimeTravel")}
          icon={playing ? <Pause /> : <Play />}
          onClick={onPlay}
        />
        <Button
          size="compact"
          className={`timeline-heading-action timeline-overview ${!activeId ? "active" : ""}`}
          aria-pressed={!activeId}
          onClick={() => onSelect(null)}
        >
          {t("overview")}
        </Button>
      </div>
      <ScrollArea ref={trackRef} axis="x" className="timeline-track" surface="panel">
        {timeline.map((moment, index) => (
          <div className="timeline-moment" data-timeline-moment-id={moment.id} key={moment.id}>
            <span aria-hidden="true">{index + 1}</span>
            <Button
              size="compact"
              className={`timeline-moment-button ${activeId === moment.id ? "active" : ""}`}
              aria-pressed={activeId === moment.id}
              // A title longer than the button ends in an ellipsis; the whole one stays here.
              title={moment.title}
              onClick={() => onSelect(moment.id)}
            >
              <span className="timeline-moment-copy">
                <b>{moment.title}</b>
                {moment.date && <small>{formatMomentDate(moment.date, locale)}</small>}
              </span>
            </Button>
          </div>
        ))}
      </ScrollArea>
      <div ref={addRef} className="timeline-add">
        <TextField
          fieldClassName="timeline-title-field"
          className="timeline-title"
          label={t("newMoment")}
          labelHidden
          value={draft}
          placeholder={t("newMoment")}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              add();
            }
          }}
        />
        <TextField
          fieldClassName="timeline-date-field"
          className="timeline-date"
          type="date"
          label={t("newMomentDate")}
          labelHidden
          value={draftDate}
          onChange={(event) => setDraftDate(event.target.value)}
        />
        <IconButton
          className="timeline-add-action"
          disabled={!draft.trim()}
          label={t("addMoment")}
          icon={<Plus />}
          onClick={add}
        />
      </div>
      {active && (
        <div ref={detailsRef} className="timeline-details">
          <TextField
            fieldClassName="timeline-detail-field"
            className="timeline-detail-input"
            label={t("name")}
            value={active.title}
            onChange={(event) => onPatch(active.id, { title: event.target.value })}
          />
          <TextField
            fieldClassName="timeline-detail-field"
            className="timeline-detail-input"
            label={t("optionalDate")}
            type="date"
            value={active.date || ""}
            onChange={(event) => onPatch(active.id, { date: event.target.value || undefined })}
          />
          <NoteEditor
            owner={{ kind: "timeline", id: active.id }}
            fieldClassName="timeline-detail-field timeline-detail-note"
            className="timeline-detail-input"
            label={t("optionalNote")}
            value={active.note || ""}
            references={active.noteReferences}
            marks={active.noteMarks}
            placeholder={t("momentNotePlaceholder")}
            onChange={(note, noteReferences, noteMarks) =>
              onPatch(active.id, { note, noteReferences, noteMarks })
            }
            size="compact"
            focus={noteFocusCopy(t, active.title)}
          />
          <IconButton
            className="timeline-delete-action"
            data-delete-scope="strip"
            tone="danger"
            label={t("deleteMoment")}
            icon={<Trash2 />}
            disabled={!!deleteBlockedReason}
            onClick={() => onDelete(active)}
          />
          {deleteBlockedReason && <p className="timeline-delete-blocked">{deleteBlockedReason}</p>}
        </div>
      )}
    </section>
  );
}
