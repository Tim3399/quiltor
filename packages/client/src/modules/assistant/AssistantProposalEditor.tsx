import { useState } from "react";
import { createPortal } from "react-dom";
import { Button, Checkbox, Dialog, ListboxSelect, TextArea, TextField } from "../../design";
import { useI18n } from "../../i18n";
import { FIGURE_KINDS, type FigureNode, type FigureState } from "../story-world";
import type { AssistantProposal } from "./model";
import { characters, LIMITS } from "./proposals";

// The draft is owned by AssistantDrawer. Switching between the compact sheet and the
// regular side panel remounts the drawer's content and this editor with it, so a draft
// held here was lost whenever a tablet was rotated.
export function AssistantProposalEditor({
  draft,
  figures,
  insideSheet,
  onDraftChange: setDraft,
  onSave,
  onClose,
}: {
  draft: AssistantProposal;
  figures: FigureState;
  /** True while AssistantDrawer is the compact modal Sheet. */
  insideSheet: boolean;
  onDraftChange: (draft: AssistantProposal) => void;
  onSave: (proposal: AssistantProposal) => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  // What the editor was opened with: a tick holds for the target it was set for.
  const [opened] = useState(draft);
  const nodes = figures.nodes.map((node) => ({ value: node.id, label: node.name || node.id }));
  const places = figures.nodes
    .filter((node) => node.type === "ort")
    .map((node) => ({ value: node.id, label: node.name || node.id }));
  const moments = (figures.timeline || []).map((moment) => ({
    value: moment.id,
    label: moment.title || moment.id,
  }));
  const relationships = figures.edges.map((edge) => ({
    value: edge.id,
    label: edge.label || `${edge.from} → ${edge.to}`,
  }));

  // Set while the fields below are built; saving waits until every text fits.
  let tooLong = false;
  const textField = (
    label: string,
    value: string | undefined,
    onChange: (value: string) => void,
    multiline = false,
    limit: number = multiline ? LIMITS.sub : LIMITS.name,
    parts = [value || ""],
  ) => {
    const error = parts.some((part) => characters(part) > limit)
      ? t("proposalTooLong", { limit })
      : undefined;
    tooLong ||= !!error;
    return multiline ? (
      <TextArea
        error={error}
        className="assistant-edit-control assistant-edit-control--multiline"
        fieldClassName="assistant-edit-field"
        label={label}
        value={value || ""}
        onChange={(event) => onChange(event.target.value)}
      />
    ) : (
      <TextField
        error={error}
        className="assistant-edit-control"
        fieldClassName="assistant-edit-field"
        label={label}
        value={value || ""}
        onChange={(event) => onChange(event.target.value)}
      />
    );
  };

  // The text stays as typed and is split when saving: splitting at every key swallowed the space
  // and the comma just typed.
  const aliasField = (aliases: FigureNode["aliases"], typed: string | undefined) => {
    const value = typed ?? (aliases || []).map((item) => item.alias).join(", ");
    // The limit is one name's, not the list's.
    return textField(
      t("proposalAliases"),
      value,
      (aliasText) => setDraft({ ...draft, aliasText } as AssistantProposal),
      false,
      LIMITS.name,
      value.split(",").map((alias) => alias.trim()),
    );
  };

  const elementField = (value: string, onChange: (elementId: string) => void) => (
    <SelectionField
      label={t("proposalElement")}
      value={value}
      options={nodes}
      onChange={onChange}
    />
  );
  const momentField = (value: string, onChange: (momentId: string) => void) => (
    <SelectionField
      label={t("proposalMoment")}
      value={value}
      options={moments}
      onChange={onChange}
    />
  );

  // On compact viewports the editor is portalled to the body, so it is its own modal above
  // the assistant sheet. Rendered inside that sheet, it was made inert together with it:
  // the overlay focus obscures every earlier modal, and the sheet contained the editor.
  // Beside the non-modal side panel it stays where it is; there a desktop listbox popover
  // only rises above the editor because the panel's stacking context holds the dialog.
  const editor = (
    <Dialog title={t("editProposal")} closeLabel={t("closeDialog")} onClose={onClose}>
      <div className="assistant-proposal-editor">
        {draft.kind === "create_element" && (
          <>
            {textField(t("proposalName"), draft.element.name, (name) =>
              setDraft({ ...draft, element: { ...draft.element, name } }),
            )}
            <SelectionField
              label={t("proposalElement")}
              value={draft.element.type || "person"}
              options={FIGURE_KINDS.map((value) => ({ value, label: value }))}
              onChange={(type) => setDraft({ ...draft, element: { ...draft.element, type } })}
            />
            {textField(t("proposalLabel"), draft.element.label, (label) =>
              setDraft({ ...draft, element: { ...draft.element, label } }),
            )}
            {textField(
              t("proposalDescription"),
              draft.element.sub,
              (sub) => setDraft({ ...draft, element: { ...draft.element, sub } }),
              true,
            )}
            {aliasField(draft.element.aliases, draft.aliasText)}
          </>
        )}
        {draft.kind === "update_element" && (
          <>
            {textField(t("proposalName"), draft.patch.name, (name) =>
              setDraft({ ...draft, patch: { ...draft.patch, name } }),
            )}
            {textField(t("proposalLabel"), draft.patch.label, (label) =>
              setDraft({ ...draft, patch: { ...draft.patch, label } }),
            )}
            {textField(
              t("proposalDescription"),
              draft.patch.sub,
              (sub) => setDraft({ ...draft, patch: { ...draft.patch, sub } }),
              true,
            )}
            {aliasField(draft.patch.aliases, draft.aliasText)}
          </>
        )}
        {draft.kind === "create_timeline_moment" && (
          <>
            {textField(t("proposalTitle"), draft.moment.title, (title) =>
              setDraft({ ...draft, moment: { ...draft.moment, title } }),
            )}
            {textField(
              t("proposalDate"),
              draft.moment.date,
              (date) => setDraft({ ...draft, moment: { ...draft.moment, date } }),
              false,
              LIMITS.date,
            )}
            {textField(
              t("proposalNote"),
              draft.moment.note,
              (note) => setDraft({ ...draft, moment: { ...draft.moment, note } }),
              true,
            )}
          </>
        )}
        {draft.kind === "create_relationship" && (
          <>
            <SelectionField
              label={t("proposalFrom")}
              value={draft.relationship.from}
              options={nodes}
              onChange={(from) =>
                setDraft({ ...draft, relationship: { ...draft.relationship, from } })
              }
            />
            <SelectionField
              label={t("proposalTo")}
              value={draft.relationship.to}
              options={nodes}
              onChange={(to) => setDraft({ ...draft, relationship: { ...draft.relationship, to } })}
            />
            {textField(t("proposalLabel"), draft.relationship.label, (label) =>
              setDraft({ ...draft, relationship: { ...draft.relationship, label } }),
            )}
            <Checkbox
              containerClassName="assistant-edit-checkbox"
              label={t("proposalDirected")}
              checked={Boolean(draft.relationship.directed)}
              onChange={() =>
                setDraft({
                  ...draft,
                  relationship: {
                    ...draft.relationship,
                    directed: !draft.relationship.directed,
                  },
                })
              }
            />
          </>
        )}
        {draft.kind === "set_relationship_at_moment" && (
          <>
            <SelectionField
              label={t("proposalGroupRelationships")}
              value={draft.relationshipId}
              options={relationships}
              onChange={(relationshipId) => setDraft({ ...draft, relationshipId })}
            />
            {momentField(draft.momentId, (momentId) => setDraft({ ...draft, momentId }))}
            {textField(t("proposalLabel"), draft.patch.label, (label) =>
              setDraft({ ...draft, patch: { ...draft.patch, label } }),
            )}
          </>
        )}
        {draft.kind === "mark_deceased" && (
          <>
            {elementField(draft.elementId, (elementId) => setDraft({ ...draft, elementId }))}
            {momentField(draft.momentId, (momentId) => setDraft({ ...draft, momentId }))}
          </>
        )}
        {draft.kind === "set_presence" && (
          <>
            {elementField(draft.elementId, (elementId) => setDraft({ ...draft, elementId }))}
            <SelectionField
              label={t("proposalPlace")}
              value={draft.placeId}
              options={places}
              onChange={(placeId) => setDraft({ ...draft, placeId })}
            />
            {!!moments.length && (
              <SelectionField
                label={t("proposalMoment")}
                value={draft.momentId || ""}
                options={[{ value: "", label: t("proposalNoMoment") }, ...moments]}
                onChange={(momentId) => setDraft({ ...draft, momentId: momentId || undefined })}
              />
            )}
          </>
        )}
        <div className="assistant-edit-actions">
          <Button onClick={onClose}>{t("cancelProposalEdit")}</Button>
          <Button
            appearance="primary"
            disabled={tooLong}
            onClick={() => {
              onSave(withoutMovedTicks(opened, withTypedNames(draft)));
              onClose();
            }}
          >
            {t("saveProposalEdit")}
          </Button>
        </div>
      </div>
    </Dialog>
  );
  return insideSheet ? createPortal(editor, document.body) : editor;
}

function withoutMovedTicks(opened: AssistantProposal, draft: AssistantProposal): AssistantProposal {
  if (
    opened.kind !== "set_relationship_at_moment" ||
    draft.kind !== "set_relationship_at_moment" ||
    (opened.relationshipId === draft.relationshipId && opened.momentId === draft.momentId)
  )
    return draft;
  const { replace: _, ...proposal } = draft;
  return proposal;
}

/** The names as typed, split at the commas. */
function withTypedNames(draft: AssistantProposal): AssistantProposal {
  if (draft.kind !== "create_element" && draft.kind !== "update_element") return draft;
  const { aliasText, ...proposal } = draft;
  if (aliasText === undefined) return proposal;
  const aliases = aliasText
    .split(",")
    .map((alias) => alias.trim())
    .filter(Boolean)
    .map((alias) => ({ alias, source: "assistant" as const }));
  return proposal.kind === "create_element"
    ? { ...proposal, element: { ...proposal.element, aliases } }
    : { ...proposal, patch: { ...proposal.patch, aliases } };
}

function SelectionField<Value extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: Value;
  options: Array<{ value: Value; label: string }>;
  onChange: (value: Value) => void;
}) {
  return (
    <div className="assistant-edit-field">
      <span>{label}</span>
      <ListboxSelect label={label} value={value} options={options} onChange={onChange} />
    </div>
  );
}
