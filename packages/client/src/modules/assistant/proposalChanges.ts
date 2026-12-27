import type { MessageKey, Translate } from "../../i18n";
import { type FigureEdge, type FigureState, kindLabel } from "../story-world";
import type { AssistantProposal } from "./model";
import {
  mergeElement,
  mergeMoment,
  mergeVersion,
  newElement,
  newMoment,
  type ProposalChange,
  proposalId,
} from "./proposals";

const LINE = {
  solid: "edgeLineSolid",
  dashed: "edgeLineDashed",
  dotted: "edgeLineDotted",
} as const;
const COLOR = {
  auto: "edgeColorAuto",
  ink: "edgeColorInk",
  gold: "edgeColorGold",
  rose: "edgeColorRose",
  moss: "edgeColorMoss",
  blue: "edgeColorBlue",
} as const;

/** Every field accepting `proposal` changes in `state`, for its card. */
export function proposalChanges(
  state: FigureState,
  proposal: AssistantProposal,
  t: Translate,
): ProposalChange[] {
  const timeline = state.timeline || [];
  // Ids of things another proposal of the same answer makes are not in the world yet.
  const element = (id: string) =>
    state.nodes.find((node) => node.id === id || node.id === proposalId(id, "n"));
  const moment = (id: string | undefined) =>
    id ? timeline.find((item) => item.id === id || item.id === proposalId(id, "t")) : undefined;
  const momentName = (id: string | undefined) =>
    id ? moment(id)?.title || id : t("proposalNoMoment");
  const yes = (value: boolean) => t(value ? "proposalYes" : "proposalNo");
  const set = (key: string, field: MessageKey, after: string | undefined, before?: string) =>
    after && after !== before ? [{ key, field, after, ...(before ? { before } : {}) }] : [];
  type Look = Partial<Pick<FigureEdge, "lineStyle" | "color" | "relationshipKind">>;
  const look = (next: Look, old: Look) => [
    ...(next.lineStyle && next.lineStyle !== old.lineStyle
      ? set(
          "lineStyle",
          "edgeLineStyle",
          t(LINE[next.lineStyle]),
          old.lineStyle && t(LINE[old.lineStyle]),
        )
      : []),
    ...(next.color && next.color !== old.color
      ? set("color", "edgeColor", t(COLOR[next.color]), old.color && t(COLOR[old.color]))
      : []),
    ...(next.relationshipKind && next.relationshipKind !== old.relationshipKind
      ? set(
          "kinship",
          "kinship",
          yes(next.relationshipKind === "kinship"),
          old.relationshipKind && yes(old.relationshipKind === "kinship"),
        )
      : []),
  ];

  if (proposal.kind === "create_element") {
    if (proposal.into) {
      const node = element(proposal.into.id);
      return node ? mergeElement(node, proposal.element, proposal.replace).changes : [];
    }
    const made = newElement(
      proposal.element,
      proposalId(proposal.tempId, "n"),
      t("defaultElementName"),
    );
    return [
      ...set("type", "proposalType", kindLabel(made.type, t)),
      ...set("label", "proposalLabel", made.label),
      ...set("sub", "proposalDescription", made.sub),
      ...(made.profile?.fields || []).flatMap((field) =>
        field.value ? [{ key: field.id, field: { name: field.key }, after: field.value }] : [],
      ),
      ...set("notes", "proposalNotes", made.profile?.notes),
      ...set("aliases", "proposalAliases", made.aliases?.map((item) => item.alias).join(", ")),
    ];
  }
  if (proposal.kind === "update_element") {
    const node = element(proposal.elementId);
    return node ? mergeElement(node, proposal.patch, proposal.replace).changes : [];
  }
  if (proposal.kind === "create_timeline_moment") {
    if (proposal.into) {
      const there = moment(proposal.into.id);
      return there ? mergeMoment(there, proposal.moment, proposal.replace).changes : [];
    }
    const made = newMoment(proposal.moment, t("newMoment"));
    return [...set("date", "proposalDate", made.date), ...set("note", "proposalNote", made.note)];
  }
  if (proposal.kind === "create_relationship") {
    const { label, directed, ...appearance } = proposal.relationship;
    return [
      ...set("label", "proposalLabel", label),
      ...set("directed", "proposalDirected", yes(!!directed)),
      ...look(appearance, { lineStyle: "solid", color: "auto", relationshipKind: "general" }).map(
        ({ before: _, ...change }) => change,
      ),
    ];
  }
  if (proposal.kind === "set_relationship_at_moment") {
    const edge = state.edges.find((item) => item.id === proposal.relationshipId);
    if (!edge) return set("label", "proposalLabel", proposal.patch.label);
    const momentId = moment(proposal.momentId)?.id ?? proposal.momentId;
    const merged = mergeVersion(edge, timeline, momentId, proposal.patch, proposal.replace);
    const { after, before } = merged;
    // A label of this moment's own is in `changes`; one it gets for the first time here.
    const first = edge.versions?.some((item) => item.momentId === momentId && item.label)
      ? []
      : set("label", "proposalLabel", proposal.patch.label);
    return [
      ...merged.changes.filter((change) => change.choose),
      ...first,
      ...set("active", "proposalActive", yes(after.active), yes(before.active)),
      ...set("directed", "proposalDirected", yes(after.directed), yes(before.directed)),
      ...look(after, before),
    ];
  }
  if (proposal.kind === "mark_deceased") {
    const old = element(proposal.elementId)?.diedMomentId;
    return set(
      "death",
      "proposalDeath",
      momentName(proposal.momentId),
      old ? momentName(old) : undefined,
    );
  }
  if (proposal.kind === "set_presence") {
    const elementId = element(proposal.elementId)?.id ?? proposal.elementId;
    const momentId = proposal.momentId
      ? (moment(proposal.momentId)?.id ?? proposal.momentId)
      : undefined;
    const old = state.presence?.find(
      (entry) => entry.elementId === elementId && (entry.momentId || undefined) === momentId,
    );
    const place = (id: string) => element(id)?.name || id;
    return [
      ...set("place", "proposalPlace", place(proposal.placeId), old && place(old.placeId)),
      { key: "moment", field: "proposalMoment", after: momentName(proposal.momentId) },
    ];
  }
  return [{ key: "positions", field: "proposalPositions", after: t("proposalYes") }];
}
