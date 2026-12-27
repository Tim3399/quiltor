import { Bold, Heading, Heading1, Heading2, Heading3, Italic } from "lucide-react";
import { type ReactNode, type RefObject, useMemo } from "react";
import { Button, DropdownMenu, IconButton, MenuItem } from "../../design";
import { useI18n } from "../../i18n";
import type { NoteHeadingLevel, NoteReference } from "../../shared";
import {
  type WorldReferenceCandidate,
  type WorldReferenceTarget,
  worldReferenceKey,
} from "../world-references";

/** What the selected text of a note is set in. */
export type ActiveNoteFormatting = {
  bold: boolean;
  italic: boolean;
  heading: NoteHeadingLevel | null;
};

/** Bold, italic and headings. A press leaves the focus, and the selection, in the text. */
export function NoteFormatToolbar({
  active,
  className,
  portalContainerRef,
  onInlineMark,
  onHeading,
  children,
}: {
  active: ActiveNoteFormatting;
  className: string;
  portalContainerRef?: RefObject<HTMLElement | null>;
  onInlineMark: (kind: "bold" | "italic") => void;
  onHeading: (level: NoteHeadingLevel) => void;
  children?: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <div
      className={`note-format-actions ${className}`.trim()}
      role="toolbar"
      aria-label={t("noteFormatting")}
    >
      <IconButton
        label={t("noteBold")}
        icon={<Bold />}
        aria-pressed={active.bold}
        onPointerDown={(event) => event.preventDefault()}
        onClick={() => onInlineMark("bold")}
      />
      <IconButton
        label={t("noteItalic")}
        icon={<Italic />}
        aria-pressed={active.italic}
        onPointerDown={(event) => event.preventDefault()}
        onClick={() => onInlineMark("italic")}
      />
      <DropdownMenu
        label={t("noteHeading")}
        compactMode="popover"
        portalContainerRef={portalContainerRef}
        renderTrigger={({ ref, ...triggerProps }) => (
          <IconButton
            {...triggerProps}
            ref={ref}
            label={t("noteHeading")}
            icon={<Heading />}
            aria-pressed={active.heading !== null}
            onPointerDown={(event) => event.preventDefault()}
          />
        )}
      >
        <MenuItem
          label={t("noteHeading1")}
          icon={<Heading1 />}
          selected={active.heading === 1}
          onSelect={() => onHeading(1)}
        />
        <MenuItem
          label={t("noteHeading2")}
          icon={<Heading2 />}
          selected={active.heading === 2}
          onSelect={() => onHeading(2)}
        />
        <MenuItem
          label={t("noteHeading3")}
          icon={<Heading3 />}
          selected={active.heading === 3}
          onSelect={() => onHeading(3)}
        />
      </DropdownMenu>
      {children}
    </div>
  );
}

/** What can be linked at the caret; the editor keeps the focus and names the active option. */
export function NoteReferenceOptions({
  id,
  candidates,
  activeIndex,
  onActivate,
  onChoose,
}: {
  id: string;
  candidates: readonly WorldReferenceCandidate[];
  activeIndex: number | undefined;
  onActivate: (index: number) => void;
  onChoose: (candidate: WorldReferenceCandidate) => void;
}) {
  const { t } = useI18n();
  return (
    <div
      id={id}
      className="note-reference-options"
      role="listbox"
      aria-label={t("noteReferencePicker")}
    >
      {candidates.length ? (
        candidates.map((candidate, index) => (
          <Button
            key={candidate.id}
            id={`${id}-option-${index}`}
            className="note-reference-option"
            appearance="ghost"
            size="compact"
            role="option"
            aria-selected={index === activeIndex}
            onPointerDown={(event) => event.preventDefault()}
            onMouseEnter={() => onActivate(index)}
            onClick={() => onChoose(candidate)}
          >
            <span className="note-reference-option__copy">
              <strong>{candidate.label}</strong>
              {candidate.detail && <small>{candidate.detail}</small>}
            </span>
          </Button>
        ))
      ) : (
        <p className="note-reference-options__empty">{t("noteReferenceNoResults")}</p>
      )}
    </div>
  );
}

/** The links of a note as buttons below it. */
export function NoteReferenceLinks({
  references,
  candidates,
  onOpen,
}: {
  references: readonly NoteReference[];
  candidates: readonly WorldReferenceCandidate[];
  onOpen: (target: WorldReferenceTarget) => void;
}) {
  const { t } = useI18n();
  const candidateByTarget = useMemo(() => {
    const index = new Map<string, WorldReferenceCandidate>();
    for (const candidate of candidates) {
      index.set(worldReferenceKey(candidate.target), candidate);
      if (candidate.target.kind === "entity" || candidate.target.kind === "place") {
        index.set(`story-node:${candidate.target.id}`, candidate);
      }
    }
    return index;
  }, [candidates]);
  return (
    <fieldset className="note-reference-links">
      <legend className="sr-only">{t("noteReferenceLinks")}</legend>
      {references.map((reference) => {
        const candidate =
          candidateByTarget.get(worldReferenceKey(reference.target)) ??
          (reference.target.kind === "entity" || reference.target.kind === "place"
            ? candidateByTarget.get(`story-node:${reference.target.id}`)
            : undefined);
        const currentLabel = candidate?.label || reference.surface;
        return (
          <Button
            key={reference.id}
            appearance="ghost"
            size="compact"
            className="note-reference-link"
            disabled={!candidate}
            onClick={() => onOpen(reference.target)}
          >
            {candidate ? currentLabel : t("noteReferenceUnavailable", { title: currentLabel })}
          </Button>
        );
      })}
    </fieldset>
  );
}
