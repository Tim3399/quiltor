import type { MessageKey, Translate } from "../../i18n";
import { normalizeEntityAliasV1 } from "../../shared/entityAliasNormalizationV1";
import { uid } from "../../shared/id";
import type {
  FigureEdge,
  FigureNode,
  FigureState,
  Profile,
  ProfileField,
  TimelineMoment,
} from "../story-world";
import {
  insertTimelineMoment,
  LEGACY_PROFILE_FIELD_KEYS,
  normalizeProfile,
  normalizeProfileFields,
} from "../story-world";
import type { AssistantProposal } from "./model";

const GRID_X = 288,
  GRID_Y = 192;

export type AssistantProposalSkipReason =
  | "missing_element"
  | "missing_moment"
  | "missing_relationship"
  | "missing_place"
  | "invalid_relationship"
  | "relationship_exists";

export type AssistantProposalApplyResult = {
  appliedIndices: number[];
  skipped: Array<{ index: number; reason: AssistantProposalSkipReason }>;
};

/** The first `limit` characters. A cut by code units could halve one, and that text cannot be saved. */
function cut(value: unknown, limit: number): string {
  return Array.from(String(value)).slice(0, limit).join("");
}

function gridPosition(index: number): { x: number; y: number } {
  return { x: 96 + (index % 4) * GRID_X, y: 96 + Math.floor(index / 4) * GRID_Y };
}

export function applyAssistantProposals(
  state: FigureState,
  proposals: AssistantProposal[],
  t: (key: MessageKey) => string,
): FigureState {
  return applyAssistantProposalsWithResult(state, proposals, t).state;
}

export function applyAssistantProposalsWithResult(
  state: FigureState,
  proposals: AssistantProposal[],
  t: (key: MessageKey) => string,
): AssistantProposalApplyResult & { state: FigureState } {
  const next: FigureState = structuredClone(state);
  const appliedIndices: number[] = [];
  const skipped: AssistantProposalApplyResult["skipped"] = [];
  next.timeline ||= [];
  const references = new Map<string, string>();
  const resolve = (value: string, prefix: "n" | "t" = "n") =>
    references.get(value) || (value.startsWith("new:") ? proposalId(value, prefix) : value);
  // Only reorder proposals the author selected. Unselected dependencies must remain
  // suggestions; accepting a relationship never implicitly creates its endpoints.
  const creationRank = (proposal: AssistantProposal) =>
    proposal.kind === "create_element" || proposal.kind === "create_timeline_moment" ? 0 : 1;
  const ordered = proposals
    .map((proposal, index) => ({ proposal, index }))
    .sort((left, right) => creationRank(left.proposal) - creationRank(right.proposal));
  for (const { proposal, index } of ordered) {
    const missing = missingProposalDependency(next, proposal, resolve);
    if (missing) {
      skipped.push({ index, reason: missing });
      continue;
    }
    if (proposal.kind === "create_element" && proposal.into) {
      const { into, element } = proposal;
      references.set(proposal.tempId, into.id);
      next.nodes = next.nodes.map((node) =>
        node.id === into.id
          ? {
              ...node,
              label: filled(node.label, element.label, into.read.label, 160),
              sub: filled(node.sub, element.sub, into.read.sub, 1000),
              profile: filledProfile(node, element.profile),
              aliases: filledAliases(node.aliases, element.aliases),
            }
          : node,
      );
    } else if (proposal.kind === "create_element") {
      const id = proposalId(proposal.tempId, "n");
      references.set(proposal.tempId, id);
      if (next.nodes.some((node) => node.id === id)) {
        appliedIndices.push(index);
        continue;
      }
      const nodeIndex = next.nodes.length;
      const element = proposal.element;
      const node: FigureNode = {
        id,
        ...gridPosition(nodeIndex),
        type: elementType(element.type),
        name: cut(element.name || t("defaultElementName"), 160),
        label: cut(element.label || "", 160),
        sub: cut(element.sub || "", 1000),
        profile: sanitizeProfile(element.profile, id),
        aliases: sanitizeAliases(element.aliases),
      };
      next.nodes.push(node);
    } else if (proposal.kind === "update_element") {
      const id = resolve(proposal.elementId);
      next.nodes = next.nodes.map((node) =>
        node.id === id
          ? {
              ...node,
              ...(typeof proposal.patch.name === "string"
                ? { name: cut(proposal.patch.name, 160) }
                : {}),
              ...(typeof proposal.patch.label === "string"
                ? { label: cut(proposal.patch.label, 160) }
                : {}),
              ...(typeof proposal.patch.sub === "string"
                ? { sub: cut(proposal.patch.sub, 1000) }
                : {}),
              ...(proposal.patch.profile
                ? {
                    profile: applyProfilePatch(node.profile, proposal.patch.profile, node.id),
                  }
                : {}),
              ...(proposal.patch.aliases
                ? { aliases: sanitizeAliases(proposal.patch.aliases) }
                : {}),
            }
          : node,
      );
    } else if (proposal.kind === "create_timeline_moment" && proposal.into) {
      const { into, moment } = proposal;
      references.set(proposal.tempId, into.id);
      next.timeline = next.timeline.map((item) => {
        if (item.id !== into.id) return item;
        const date = filled(item.date, moment.date, into.read.date, 20);
        const note = filled(item.note, moment.note, into.read.note, 1000);
        const after = { ...item, ...(date ? { date } : {}), ...(note ? { note } : {}) };
        // References and marks are positions in the note: they do not hold in another text.
        if (note && note !== item.note) {
          delete after.noteReferences;
          delete after.noteMarks;
        }
        return after;
      });
    } else if (proposal.kind === "create_timeline_moment") {
      const id = proposalId(proposal.tempId, "t");
      references.set(proposal.tempId, id);
      if (next.timeline.some((moment) => moment.id === id)) {
        appliedIndices.push(index);
        continue;
      }
      const moment: TimelineMoment = {
        id,
        title: cut(proposal.moment.title || t("newMoment"), 160),
      };
      if (proposal.moment.date) moment.date = cut(proposal.moment.date, 20);
      if (proposal.moment.note) moment.note = cut(proposal.moment.note, 1000);
      next.timeline = insertTimelineMoment(next.timeline, moment, next.timeline.length);
    } else if (proposal.kind === "create_relationship") {
      const from = resolve(proposal.relationship.from),
        to = resolve(proposal.relationship.to);
      if (from === to) {
        skipped.push({ index, reason: "invalid_relationship" });
        continue;
      }
      const directed = !!proposal.relationship.directed;
      const duplicate = next.edges.some((edge) =>
        directed
          ? edge.from === from && edge.to === to && !!edge.directed
          : !edge.directed &&
            new Set([edge.from, edge.to]).has(from) &&
            new Set([edge.from, edge.to]).has(to),
      );
      if (duplicate) {
        skipped.push({ index, reason: "relationship_exists" });
        continue;
      }
      next.edges.push({
        id: uid("e"),
        from,
        to,
        label: cut(proposal.relationship.label || "", 160),
        directed: directed,
        ...relationshipAppearance(proposal.relationship),
      });
    } else if (proposal.kind === "set_relationship_at_moment") {
      const relationshipId = resolve(proposal.relationshipId),
        momentId = resolve(proposal.momentId, "t");
      next.edges = next.edges.map((edge) => {
        if (edge.id !== relationshipId) return edge;
        const current = relationshipStateAtMoment(edge, next.timeline || [], momentId);
        const appearance = applyRelationshipAppearance(current.appearance, proposal.patch);
        const version = {
          momentId,
          label: proposal.patch.label ?? current.label,
          active: proposal.patch.active ?? current.active,
          directed: proposal.patch.directed ?? current.directed,
          ...appearance,
        };
        return {
          ...edge,
          versions: [
            ...(edge.versions || []).filter((item) => item.momentId !== momentId),
            version,
          ],
        };
      });
    } else if (proposal.kind === "mark_deceased") {
      const elementId = resolve(proposal.elementId),
        momentId = resolve(proposal.momentId, "t");
      next.nodes = next.nodes.map((node) =>
        node.id === elementId ? { ...node, diedMomentId: momentId } : node,
      );
    } else if (proposal.kind === "set_presence") {
      const elementId = resolve(proposal.elementId),
        placeId = resolve(proposal.placeId),
        momentId = proposal.momentId ? resolve(proposal.momentId, "t") : undefined;
      next.presence ||= [];
      next.presence = [
        ...next.presence.filter(
          (entry) => !(entry.elementId === elementId && (entry.momentId || undefined) === momentId),
        ),
        { id: uid("p"), elementId, placeId, ...(momentId ? { momentId } : {}) },
      ];
    } else if (proposal.kind === "arrange_elements") {
      next.nodes = arrangeNodes(next.nodes, next.edges, proposal.strategy);
    }
    appliedIndices.push(index);
  }
  return {
    state: next,
    appliedIndices: appliedIndices.sort((left, right) => left - right),
    skipped,
  };
}

function missingProposalDependency(
  state: FigureState,
  proposal: AssistantProposal,
  resolve: (id: string, prefix?: "n" | "t") => string,
): AssistantProposalSkipReason | null {
  if (proposal.kind === "create_element" && proposal.into) {
    const { id } = proposal.into;
    return state.nodes.some((node) => node.id === id) ? null : "missing_element";
  }
  if (proposal.kind === "create_timeline_moment" && proposal.into) {
    const { id } = proposal.into;
    return state.timeline?.some((moment) => moment.id === id) ? null : "missing_moment";
  }
  const hasElement = (id: string) => state.nodes.some((node) => node.id === resolve(id));
  const hasMoment = (id: string) =>
    state.timeline?.some((moment) => moment.id === resolve(id, "t"));
  if (proposal.kind === "create_relationship") {
    if (!hasElement(proposal.relationship.from) || !hasElement(proposal.relationship.to))
      return "missing_element";
  }
  if (
    proposal.kind === "update_element" ||
    proposal.kind === "mark_deceased" ||
    proposal.kind === "set_presence"
  ) {
    if (!hasElement(proposal.elementId)) return "missing_element";
  }
  if (proposal.kind === "set_relationship_at_moment") {
    if (!state.edges.some((edge) => edge.id === resolve(proposal.relationshipId)))
      return "missing_relationship";
  }
  if (
    proposal.kind === "mark_deceased" ||
    proposal.kind === "set_relationship_at_moment" ||
    proposal.kind === "set_presence"
  ) {
    // Only a presence may be without a moment.
    const optional = proposal.kind === "set_presence" && !proposal.momentId;
    if (!optional && !hasMoment(proposal.momentId ?? "")) return "missing_moment";
  }
  if (
    proposal.kind === "set_presence" &&
    !state.nodes.some((node) => node.id === resolve(proposal.placeId) && node.type === "ort")
  )
    return "missing_place";
  return null;
}

/** The kind of element a proposal makes: one the world does not know is a person. */
export function elementType(type: string | undefined): FigureNode["type"] {
  const known = ["ort", "konzept", "tier", "organisation", "objekt"].includes(type || "");
  return known ? (type as FigureNode["type"]) : "person";
}

/** What makes two names of one kind the same for the author; empty without a name. */
export function nameKey(name = "", kind = ""): string {
  const plain = name.trim().replace(/\s+/g, " ").toLocaleLowerCase();
  return plain && `${kind}:${plain}`;
}

type Named = { id?: string; key: string };

/** Whether two things are the same: one id, or one kind and name (`nameKey`). Holds for elements,
 * places, moments, profile fields and other names. */
export function isSame(left: Named, right: Named): boolean {
  return (left.id !== undefined && left.id === right.id) || (!!left.key && left.key === right.key);
}

/** A value after a proposal was added to it. What is there stays whole; only an empty place takes
 * what the AI wrote, up to `limit`. What the author wrote into the proposal, so what differs from
 * `read`, goes in as it is. */
function filled(
  current: string | undefined,
  proposed: string | undefined,
  read: string | undefined,
  limit: number,
): string {
  if (proposed && proposed !== read) return proposed;
  return current || cut(proposed || "", limit);
}

function filledProfile(node: FigureNode, proposed: Profile | undefined): FigureNode["profile"] {
  const patch = sanitizeProfilePatch(proposed, node.id);
  const current = normalizeProfile(node.profile || {}, node.id);
  const fields = [...(current.fields || [])];
  const named = ({ id, key }: ProfileField) => ({ id, key: nameKey(key) });
  for (const field of patch.fields || []) {
    const at = fields.findIndex((there) => isSame(named(there), named(field)));
    if (at < 0) fields.push(field);
    else
      fields[at] = {
        ...fields[at],
        value: filled(fields[at].value, field.value, field.value, 4000),
      };
  }
  const notes = filled(current.notes, patch.notes, patch.notes, 4000);
  return { ...current, fields, ...(notes ? { notes } : {}) };
}

/** Whether two other names are one: by `nameKey`, or as the contract compares them. */
function sameAlias(left: string, right: string): boolean {
  return (
    nameKey(left) === nameKey(right) ||
    normalizeEntityAliasV1(left) === normalizeEntityAliasV1(right)
  );
}

function filledAliases(current: FigureNode["aliases"] = [], proposed: FigureNode["aliases"]) {
  const known = ({ alias }: { alias: string }) =>
    current.some((there) => sameAlias(there.alias, alias));
  return [...current, ...(sanitizeAliases(proposed) || []).filter((item) => !known(item))];
}

export function proposalId(value: string, prefix: "n" | "t") {
  let hash = 2166136261;
  for (const character of value) hash = Math.imul(hash ^ character.charCodeAt(0), 16777619);
  return `${prefix}ai${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

export function scopeAssistantProposals(
  proposals: AssistantProposal[],
  scope: string,
): AssistantProposal[] {
  const scoped = (value: string) =>
    value.startsWith("new:")
      ? `new:${value.startsWith("new:moment:") ? "moment:" : ""}${scope}:${value.replace(/^new:(moment:)?/, "")}`
      : value;
  return proposals.map((proposal) => {
    if (proposal.kind === "create_element" || proposal.kind === "create_timeline_moment")
      return { ...proposal, tempId: scoped(proposal.tempId) };
    if (proposal.kind === "update_element")
      return { ...proposal, elementId: scoped(proposal.elementId) };
    if (proposal.kind === "create_relationship")
      return {
        ...proposal,
        relationship: {
          ...proposal.relationship,
          from: scoped(proposal.relationship.from),
          to: scoped(proposal.relationship.to),
        },
      };
    if (proposal.kind === "set_relationship_at_moment")
      return {
        ...proposal,
        relationshipId: scoped(proposal.relationshipId),
        momentId: scoped(proposal.momentId),
      };
    if (proposal.kind === "mark_deceased")
      return {
        ...proposal,
        elementId: scoped(proposal.elementId),
        momentId: scoped(proposal.momentId),
      };
    if (proposal.kind === "set_presence")
      return {
        ...proposal,
        elementId: scoped(proposal.elementId),
        placeId: scoped(proposal.placeId),
        ...(proposal.momentId ? { momentId: scoped(proposal.momentId) } : {}),
      };
    return proposal;
  });
}

function sanitizeProfile(profile: Record<string, unknown> | undefined, ownerId: string): Profile {
  const patch = sanitizeProfilePatch(profile, ownerId);
  return { ...patch, fields: patch.fields || [] };
}

function sanitizeProfilePatch(
  profile: Record<string, unknown> | undefined,
  ownerId: string,
): Pick<Profile, "notes" | "fields"> {
  if (!profile) return {};
  const result: Pick<Profile, "notes" | "fields"> = {};
  if (typeof profile.notes === "string") result.notes = cut(profile.notes, 4000);
  if (Array.isArray(profile.fields)) {
    const fields: ProfileField[] = [];
    const seenIds = new Set<string>();
    for (const candidate of profile.fields) {
      if (
        !candidate ||
        typeof candidate !== "object" ||
        typeof candidate.id !== "string" ||
        typeof candidate.key !== "string" ||
        typeof candidate.value !== "string"
      )
        continue;
      const id = candidate.id.trim();
      if (!id || seenIds.has(id)) continue;
      seenIds.add(id);
      fields.push({
        ...candidate,
        id,
        key: cut(candidate.key, 160),
        value: cut(candidate.value, 4000),
      });
    }
    result.fields = fields;
    return result;
  }
  const legacy: Profile = {};
  for (const key of LEGACY_PROFILE_FIELD_KEYS) {
    if (typeof profile[key] === "string") legacy[key] = cut(profile[key], 4000);
  }
  const fields = normalizeProfileFields(legacy, ownerId);
  if (fields.length) result.fields = fields;
  return result;
}

function applyProfilePatch(
  current: FigureNode["profile"],
  patch: Record<string, unknown>,
  ownerId: string,
): NonNullable<FigureNode["profile"]> {
  const canonicalCurrent = normalizeProfile(current || {}, ownerId);
  const sanitized = sanitizeProfilePatch(patch, ownerId);
  const next = { ...canonicalCurrent };
  if (sanitized.fields) {
    const incoming = new Map(sanitized.fields.map((field) => [field.id, field]));
    next.fields = [
      ...(canonicalCurrent.fields || []).map((field) => {
        const update = incoming.get(field.id);
        return update ? { ...field, ...update } : field;
      }),
      ...sanitized.fields.filter(
        (field) =>
          !(canonicalCurrent.fields || []).some((currentField) => currentField.id === field.id),
      ),
    ];
  }
  if (typeof sanitized.notes === "string") next.notes = sanitized.notes;
  if (typeof sanitized.notes === "string" && sanitized.notes !== current?.notes) {
    next.noteReferences = [];
    next.noteMarks = [];
  }
  return next;
}

function sanitizeAliases(aliases?: FigureNode["aliases"]): FigureNode["aliases"] {
  const seen: string[] = [];
  return (aliases || []).flatMap((item) => {
    const alias = typeof item?.alias === "string" ? cut(item.alias.trim(), 160) : "";
    // The contract refuses a name of punctuation alone, and two that differ only in it.
    if (!normalizeEntityAliasV1(alias) || seen.some((there) => sameAlias(there, alias))) return [];
    seen.push(alias);
    return [{ alias, source: "assistant" as const }];
  });
}

type RelationshipAppearance = {
  lineStyle: NonNullable<FigureEdge["lineStyle"]>;
  relationshipKind: NonNullable<FigureEdge["relationshipKind"]>;
  color: NonNullable<FigureEdge["color"]>;
};

type RelationshipAppearanceSource = Pick<
  FigureEdge,
  "lineStyle" | "relationshipKind" | "color" | "style"
>;

const DEFAULT_RELATIONSHIP_APPEARANCE: RelationshipAppearance = {
  lineStyle: "solid",
  relationshipKind: "general",
  color: "auto",
};

function applyRelationshipAppearance(
  current: RelationshipAppearance,
  source: Partial<RelationshipAppearanceSource>,
): RelationshipAppearance {
  let next = { ...current };
  if (["solid", "dashed", "blood", "gold"].includes(String(source.style))) {
    next = {
      lineStyle: source.style === "dashed" ? "dashed" : "solid",
      relationshipKind: source.style === "blood" ? "kinship" : "general",
      color: source.style === "gold" ? "gold" : "auto",
    };
  }
  if (["solid", "dashed", "dotted"].includes(String(source.lineStyle)))
    next.lineStyle = source.lineStyle as RelationshipAppearance["lineStyle"];
  if (["general", "kinship"].includes(String(source.relationshipKind)))
    next.relationshipKind = source.relationshipKind as RelationshipAppearance["relationshipKind"];
  if (["auto", "ink", "gold", "rose", "moss", "blue"].includes(String(source.color)))
    next.color = source.color as RelationshipAppearance["color"];
  return next;
}

function relationshipAppearance(
  source: Partial<RelationshipAppearanceSource>,
): RelationshipAppearance {
  return applyRelationshipAppearance(DEFAULT_RELATIONSHIP_APPEARANCE, source);
}

function relationshipStateAtMoment(
  edge: FigureEdge,
  timeline: TimelineMoment[],
  momentId: string,
): {
  label: string | undefined;
  active: boolean;
  directed: boolean;
  appearance: RelationshipAppearance;
} {
  const momentIndexes = new Map(timeline.map((moment, index) => [moment.id, index]));
  const activeIndex = momentIndexes.get(momentId) ?? Number.POSITIVE_INFINITY;
  const state = {
    label: edge.label,
    active: edge.active ?? true,
    directed: !!edge.directed,
    appearance: relationshipAppearance(edge),
  };
  const versions = [...(edge.versions || [])]
    .filter((version) => (momentIndexes.get(version.momentId) ?? activeIndex + 1) <= activeIndex)
    .sort(
      (left, right) =>
        (momentIndexes.get(left.momentId) ?? activeIndex + 1) -
        (momentIndexes.get(right.momentId) ?? activeIndex + 1),
    );
  for (const version of versions) {
    if (typeof version.label === "string") state.label = version.label;
    if (typeof version.active === "boolean") state.active = version.active;
    if (typeof version.directed === "boolean") state.directed = version.directed;
    state.appearance = applyRelationshipAppearance(state.appearance, version);
  }
  return state;
}

function arrangeNodes(nodes: FigureNode[], edges: FigureEdge[], strategy: "thematic" | "grid") {
  if (strategy === "grid") return nodes.map((node, index) => ({ ...node, ...gridPosition(index) }));
  const remaining = new Set(nodes.map((node) => node.id));
  const neighbours = new Map(nodes.map((node) => [node.id, new Set<string>()]));
  for (const edge of edges) {
    neighbours.get(edge.from)?.add(edge.to);
    neighbours.get(edge.to)?.add(edge.from);
  }
  const groups: FigureNode[][] = [];
  while (remaining.size) {
    const first = remaining.values().next().value as string,
      queue = [first],
      ids: string[] = [];
    remaining.delete(first);
    while (queue.length) {
      const id = queue.shift();
      if (id === undefined) continue;
      ids.push(id);
      for (const neighbour of neighbours.get(id) || [])
        if (remaining.delete(neighbour)) queue.push(neighbour);
    }
    groups.push(
      ids
        .flatMap((id) => {
          const node = nodes.find((candidate) => candidate.id === id);
          return node ? [node] : [];
        })
        .sort(
          (a, b) =>
            (b.type === "person" ? 1 : 0) - (a.type === "person" ? 1 : 0) ||
            a.name.localeCompare(b.name),
        ),
    );
  }
  groups.sort((a, b) => b.length - a.length);
  const positioned = new Map<string, { x: number; y: number }>();
  let originX = 96,
    originY = 96,
    rowHeight = 0;
  for (const group of groups) {
    const columns = Math.min(3, group.length),
      width = Math.max(1, columns) * GRID_X,
      rows = Math.ceil(group.length / columns),
      height = rows * GRID_Y;
    if (originX > 96 && originX + width > 1248) {
      originX = 96;
      originY += rowHeight + GRID_Y;
      rowHeight = 0;
    }
    group.forEach((node, index) => {
      positioned.set(node.id, {
        x: originX + (index % columns) * GRID_X,
        y: originY + Math.floor(index / columns) * GRID_Y,
      });
    });
    originX += width + GRID_X;
    rowHeight = Math.max(rowHeight, height);
  }
  return nodes.map((node) => {
    const position = positioned.get(node.id);
    return position ? { ...node, ...position } : node;
  });
}

export function proposalLabel(proposal: AssistantProposal, state: FigureState, t: Translate) {
  const nodeName = (id: string) =>
    state.nodes.find((node) => node.id === id)?.name || id.replace("new:", `${t("newPrefix")}: `);
  if (proposal.kind === "create_element")
    return t("createElementLabel", { name: proposal.element.name || t("withoutName") });
  if (proposal.kind === "update_element")
    return t("updateElementLabel", { name: nodeName(proposal.elementId) });
  if (proposal.kind === "create_timeline_moment")
    return t("createMomentLabel", { title: proposal.moment.title || t("untitled") });
  if (proposal.kind === "create_relationship")
    return t("createRelationshipLabel", {
      from: nodeName(proposal.relationship.from),
      to: nodeName(proposal.relationship.to),
    });
  if (proposal.kind === "set_relationship_at_moment")
    return t("updateRelationshipStateLabel", {
      label: proposal.patch.label || t("statusFallback"),
    });
  if (proposal.kind === "arrange_elements") return t("rearrangeElementsLabel");
  if (proposal.kind === "set_presence")
    return `${nodeName(proposal.elementId)} → ${nodeName(proposal.placeId)}`;
  return t("setDeathMomentLabel", { name: nodeName(proposal.elementId) });
}
