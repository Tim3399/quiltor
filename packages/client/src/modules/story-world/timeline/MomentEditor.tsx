import { useEffect, useRef } from "react";
import { TextField } from "../../../design";
import type { Translate, UiLocale } from "../../../i18n";
import { NoteEditor, noteFocusCopy } from "../../notes";
import type { TimelineMoment, TimeSystem } from "../model";
import { MomentCalendarFields, RelativeMomentFields } from "./MomentTimeFields";

export interface MomentEditorProps {
  timeline: TimelineMoment[];
  system: TimeSystem;
  moment: TimelineMoment;
  index: number;
  relativeAmount: number;
  relativeDirection: "before" | "after";
  relativeBaseId: string;
  locale: UiLocale;
  t: Translate;
  onPatch: (patch: Partial<TimelineMoment>) => void;
  onStartChange: (time: number, precision: NonNullable<TimelineMoment["precision"]>) => void;
  onEndChange: (time: number, precision: NonNullable<TimelineMoment["precision"]>) => void;
  onClearEnd: () => void;
  onRelativeChange: (amount: number, direction: "before" | "after", baseId: string) => void;
  /** Puts the focus into the name once, for a moment that was just made. */
  focusName?: boolean;
  onNameFocused?: () => void;
}

/** The form of the selected timeline moment: the body of its detail panel. */
export function MomentEditor({
  timeline,
  system,
  moment,
  index,
  relativeAmount,
  relativeDirection,
  relativeBaseId,
  locale,
  t,
  onPatch,
  onStartChange,
  onEndChange,
  onClearEnd,
  onRelativeChange,
  focusName = false,
  onNameFocused,
}: MomentEditorProps) {
  const nameRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!focusName) return;
    nameRef.current?.focus();
    onNameFocused?.();
  }, [focusName, onNameFocused]);
  return (
    <section className="timeline-meta-card">
      <TextField
        ref={nameRef}
        fieldClassName="timeline-title-field"
        label={t("name")}
        value={moment.title}
        onChange={(event) => onPatch({ title: event.target.value })}
      />
      <NoteEditor
        owner={{ kind: "timeline", id: moment.id }}
        fieldClassName="timeline-note-field"
        className="timeline-note-control"
        label={t("optionalNote")}
        value={moment.note || ""}
        references={moment.noteReferences}
        marks={moment.noteMarks}
        placeholder={t("timelineNotePlaceholder")}
        onChange={(note, noteReferences, noteMarks) => onPatch({ note, noteReferences, noteMarks })}
        focus={noteFocusCopy(t, moment.title)}
      />
      {system.kind !== "relative" && (
        <MomentCalendarFields
          system={system}
          moment={moment}
          fallback={index}
          onStartChange={onStartChange}
          onEndChange={onEndChange}
          onClearEnd={onClearEnd}
          locale={locale}
          t={t}
        />
      )}
      {system.kind === "relative" && timeline.length > 1 && (
        <RelativeMomentFields
          system={system}
          timeline={timeline}
          selected={moment}
          amount={relativeAmount}
          direction={relativeDirection}
          baseId={relativeBaseId}
          onChange={onRelativeChange}
          t={t}
        />
      )}
    </section>
  );
}
