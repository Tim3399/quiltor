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
  const { t } = useI18n();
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
  // code learns of it, so the width is named only there.
  useEffect(() => {
    if (playing || !activeId) return;
    if (isPacked(addRef.current)) {
      // Everything fits: the strip starts at its top, so heading and track stay in view.
      detailsRef.current?.parentElement?.scrollTo?.({ top: 0 });
      // A field in the hidden row that had the focus would drop it to the page.
      if (addRef.current?.contains(document.activeElement)) {
        focusMoment(trackRef.current, activeId);
      }
    } else {
      // Wider than a phone standing up the strip is capped at 40% of the stage and scrolls
      // inside, and a touch screen shows no scrollbar: bring the details in (F-328-7, F-409-1).
      detailsRef.current?.scrollIntoView?.({ block: "nearest" });
    }
  }, [activeId, playing]);

  // Turning the phone while the focus is in the new-moment row: the row goes away with the
  // focus, and no choice or playback step is there to hand it on (F-409-3).
  const focusWasInAddRow = useRef(false);
  useEffect(() => {
    const track = (event: FocusEvent) => {
      focusWasInAddRow.current = !!addRef.current?.contains(event.target as Node);
    };
    const onResize = () => {
      requestAnimationFrame(() => {
        // Either the page has already taken the focus, or it still sits on the field that the
        // style update is about to hide (the browser fixes the focus up after this frame).
        const lost =
          !document.activeElement ||
          document.activeElement === document.body ||
          !!addRef.current?.contains(document.activeElement);
        if (activeId && focusWasInAddRow.current && lost && isPacked(addRef.current)) {
          focusWasInAddRow.current = false;
          focusMoment(trackRef.current, activeId);
        }
      });
    };
    document.addEventListener("focusin", track);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("focusin", track);
      window.removeEventListener("resize", onResize);
    };
  }, [activeId]);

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
                {moment.date && <small>{formatMomentDate(moment.date)}</small>}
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
