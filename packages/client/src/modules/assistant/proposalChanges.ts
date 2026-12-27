import type { MessageKey, Translate } from "../../i18n";
import { type FigureEdge, type FigureState, kindLabel } from "../story-world";
import type { AssistantProposal } from "./model";
import {
  cut,
  LIMITS,
  mergeElement,
  mergeMoment,
  mergeVersion,
  newElement,
  newMoment,
  type ProposalChange,
  proposalId,
  relationshipAppearance,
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

type World = {
  /** The id a proposal's reference stands for, as accepting reads it. */
  resolve?: (value: string, prefix?: "n" | "t") => string;
  /** The names of what the answer makes (`proposedNames`). */
  names?: Map<string, string>;
};

const own = (value: string, prefix: "n" | "t" = "n") =>
  value.startsWith("new:") ? proposalId(value, prefix) : value;

/** Every field accepting `proposal` changes in `state`, for its card. */
export function proposalChanges(
  state: FigureState,
  proposal: AssistantProposal,
  t: Translate,
  { resolve = own, names = new Map() }: World = {},
): ProposalChange[] {
  const timeline = state.timeline || [];
  const element = (id: string) => state.nodes.find((node) => node.id === resolve(id));
  const moment = (id: string | undefined) =>
    id ? timeline.find((item) => item.id === resolve(id, "t")) : undefined;
  // Never an id: what is new and not accepted yet by its proposed name, what is gone as a word.
  const momentName = (id: string | undefined) =>
    id ? moment(id)?.title || names.get(id) || t("proposalGone") : t("proposalNoMoment");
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
      return node ? mergeElement(node, proposal.element, t, proposal.replace).changes : [];
    }
    const made = newElement(proposal.element, proposalId(proposal.tempId, "n"), t);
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
    return node ? mergeElement(node, proposal.patch, t, proposal.replace).changes : [];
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
    const { label, directed } = proposal.relationship;
    // As accepting reads it, the old `style` of a stored proposal among it.
    const appearance = relationshipAppearance(proposal.relationship);
    return [
      ...set("label", "proposalLabel", cut(label || "", LIMITS.label)),
      ...set("directed", "proposalDirected", yes(!!directed)),
      ...look(appearance, { lineStyle: "solid", color: "auto", relationshipKind: "general" }).map(
        ({ before: _, ...change }) => change,
      ),
    ];
  }
  if (proposal.kind === "set_relationship_at_moment") {
    const edge = state.edges.find((item) => item.id === resolve(proposal.relationshipId));
    if (!edge) return set("label", "proposalLabel", cut(proposal.patch.label || "", LIMITS.label));
    const momentId = resolve(proposal.momentId, "t");
    const merged = mergeVersion(edge, timeline, momentId, proposal.patch, proposal.replace);
    const { after, before } = merged;
    // A label of this moment's own is in `changes`; one it gets for the first time here.
    const first = edge.versions?.some((item) => item.momentId === momentId && item.label)
      ? []
      : set("label", "proposalLabel", cut(proposal.patch.label || "", LIMITS.label));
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
    const elementId = resolve(proposal.elementId);
    const momentId = proposal.momentId ? resolve(proposal.momentId, "t") : undefined;
    const old = state.presence?.find(
      (entry) => entry.elementId === elementId && (entry.momentId || undefined) === momentId,
    );
    const place = (id: string) => element(id)?.name || names.get(id) || t("proposalGone");
    return [
      ...set("place", "proposalPlace", place(proposal.placeId), old && place(old.placeId)),
      { key: "moment", field: "proposalMoment", after: momentName(proposal.momentId) },
    ];
  }
  return [{ key: "positions", field: "proposalPositions", after: t("proposalYes") }];
}

/** The card's list: what accepting changes after the proposals before it, a text an earlier one
 * brings too among it, with a word where the AI's text is cut. */
export function cardChanges(
  after: ProposalChange[],
  alone: ProposalChange[],
  cuts: { key: string; field: MessageKey; limit: number; value: string }[],
): ProposalChange[] {
  const changes = [...after, ...alone.filter(({ key }) => !after.some((item) => item.key === key))];
  for (const { key, field, limit, value } of cuts) {
    const at = changes.findIndex((change) => change.key === key);
    const shown = changes[at];
    if (shown) changes[at] = { ...shown, cut: limit };
    else changes.push({ key, field, after: cut(value, limit), cut: limit });
  }
  return changes;
}
