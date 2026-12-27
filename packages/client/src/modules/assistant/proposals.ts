import { availableLocales, type MessageKey, messageCatalog, type Translate } from "../../i18n";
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
  PROFILE_FIELD_TEMPLATES,
} from "../story-world";
import type { AssistantProposal } from "./model";

type ResolveId = (value: string, prefix?: "n" | "t") => string;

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
export function cut(value: unknown, limit: number): string {
  return Array.from(String(value)).slice(0, limit).join("");
}

/** As `cut` counts. */
export const characters = (value: string) => Array.from(value).length;

export const LIMITS = {
  name: 160,
  label: 160,
  title: 160,
  sub: 1000,
  note: 1000,
  date: 20,
} as const;

const FIELD_NAMES = {
  name: "proposalName",
  label: "proposalLabel",
  title: "proposalTitle",
  sub: "proposalDescription",
  note: "proposalNote",
  date: "proposalDate",
} as const;

type Text = { key: string; field: MessageKey; limit: number; value: string };

/** The texts of a proposal that have a limit. */
function limitedTexts(proposal: AssistantProposal): Text[] {
  const source: Record<string, unknown> =
    proposal.kind === "create_element"
      ? proposal.element
      : proposal.kind === "update_element" || proposal.kind === "set_relationship_at_moment"
        ? proposal.patch
        : proposal.kind === "create_timeline_moment"
          ? proposal.moment
          : proposal.kind === "create_relationship"
            ? proposal.relationship
            : {};
  const texts: Text[] = [];
  for (const key of Object.keys(LIMITS) as (keyof typeof LIMITS)[]) {
    const value = source[key];
    if (typeof value === "string")
      texts.push({ key, field: FIELD_NAMES[key], limit: LIMITS[key], value });
  }
  for (const item of (source.aliases as FigureNode["aliases"]) || [])
    texts.push({ key: "aliases", field: "proposalAliases", limit: LIMITS.name, value: item.alias });
  return texts;
}

/** The texts over their limit: the author's, which are never cut and have to be shortened, and the
 * AI's, which accepting cuts. `original` is the proposal as the AI made it. */
export function overLimit(original: AssistantProposal, proposal: AssistantProposal = original) {
  const made = limitedTexts(original);
  const over = limitedTexts(proposal).filter((text) => characters(text.value) > text.limit);
  const ai = (text: Text) =>
    made.some((there) => there.key === text.key && there.value === text.value);
  return { authors: over.filter((text) => !ai(text)), ai: over.filter(ai) };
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
  /** For the cards: sees the world as each proposal meets it. */
  observe?: (index: number, state: FigureState, resolve: ResolveId) => void,
  /** Whether proposal `index` is applied, or only observed. */
  accepts: (index: number) => boolean = () => true,
): AssistantProposalApplyResult & { state: FigureState; changed: boolean } {
  const next: FigureState = structuredClone(state);
  const appliedIndices: number[] = [];
  const skipped: AssistantProposalApplyResult["skipped"] = [];
  next.timeline ||= [];
  const before = JSON.stringify(next);
  const references = new Map<string, string>();
  const resolve: ResolveId = (value, prefix = "n") =>
    references.get(value) || (value.startsWith("new:") ? proposalId(value, prefix) : value);
  // Only reorder proposals the author selected. Unselected dependencies must remain
  // suggestions; accepting a relationship never implicitly creates its endpoints.
  const creationRank = (proposal: AssistantProposal) =>
    proposal.kind === "create_element" || proposal.kind === "create_timeline_moment" ? 0 : 1;
  const ordered = proposals
    .map((proposal, index) => ({ proposal, index }))
    .sort((left, right) => creationRank(left.proposal) - creationRank(right.proposal));
  for (const { proposal, index } of ordered) {
    observe?.(index, next, resolve);
    if (!accepts(index)) continue;
    const missing = missingProposalDependency(next, proposal, resolve);
    if (missing) {
      skipped.push({ index, reason: missing });
      continue;
    }
    if (proposal.kind === "create_element" && proposal.into) {
      const { into, element } = proposal;
      references.set(proposal.tempId, into.id);
      next.nodes = next.nodes.map((node) =>
        node.id === into.id ? mergeElement(node, element, t, proposal.replace).after : node,
      );
    } else if (proposal.kind === "create_element") {
      const id = proposalId(proposal.tempId, "n");
      references.set(proposal.tempId, id);
      if (next.nodes.some((node) => node.id === id)) {
        appliedIndices.push(index);
        continue;
      }
      const node: FigureNode = {
        id,
        ...gridPosition(next.nodes.length),
        ...newElement(proposal.element, id, t),
      };
      next.nodes.push(node);
    } else if (proposal.kind === "update_element") {
      const id = resolve(proposal.elementId);
      next.nodes = next.nodes.map((node) =>
        node.id === id ? mergeElement(node, proposal.patch, t, proposal.replace).after : node,
      );
    } else if (proposal.kind === "create_timeline_moment" && proposal.into) {
      const { into, moment } = proposal;
      references.set(proposal.tempId, into.id);
      next.timeline = next.timeline.map((item) =>
        item.id === into.id ? mergeMoment(item, moment, proposal.replace).after : item,
      );
    } else if (proposal.kind === "create_timeline_moment") {
      const id = proposalId(proposal.tempId, "t");
      references.set(proposal.tempId, id);
      if (next.timeline.some((moment) => moment.id === id)) {
        appliedIndices.push(index);
        continue;
      }
      const moment = { id, ...newMoment(proposal.moment, t("newMoment")) };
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
        const version = mergeVersion(
          edge,
          next.timeline || [],
          momentId,
          proposal.patch,
          proposal.replace,
        ).after;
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
    changed: JSON.stringify(next) !== before,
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

/** Whether two other names are one, as the contract compares them. */
function sameAlias(left: string, right: string): boolean {
  return normalizeEntityAliasV1(left) === normalizeEntityAliasV1(right);
}

function filledAliases(current: FigureNode["aliases"] = [], proposed: FigureNode["aliases"]) {
  const known = ({ alias }: { alias: string }) =>
    current.some((there) => sameAlias(there.alias, alias));
  return [...current, ...(sanitizeAliases(proposed) || []).filter((item) => !known(item))];
}

/** One thing accepting a proposal does, as its card names it. */
export type ProposalChange = {
  /** Stable; `replace` of the proposal names it. */
  key: string;
  field: MessageKey | { name: string };
  /** What is there now and would be gone. */
  before?: string;
  after: string;
  /** A written text of the author's: replaced only on the author's tick (D-838, D-850). */
  choose?: boolean;
  /** The limit the AI's text is cut to. */
  cut?: number;
};

type Merged<T> = { after: T; changes: ProposalChange[] };

/** What a proposed text does to the one that is there: an empty one nothing, an empty place is
 * filled, a different text replaces only where ticked. */
function text(
  changes: ProposalChange[],
  key: string,
  field: ProposalChange["field"],
  current: string | undefined,
  proposed: string | undefined,
  replace: readonly string[],
): string | undefined {
  if (!proposed?.trim() || proposed === current) return current;
  if (!current?.trim()) {
    changes.push({ key, field, after: proposed });
    return proposed;
  }
  changes.push({ key, field, before: current, after: proposed, choose: true });
  return replace.includes(key) ? proposed : current;
}

type ProposedElement = Partial<Pick<FigureNode, "name" | "label" | "sub" | "aliases">> & {
  profile?: Record<string, unknown>;
};

/** A recommended profile field is one, whatever language its name was given in. */
function fieldKey(name: string): string {
  const key = nameKey(name);
  const template = PROFILE_FIELD_TEMPLATES.find(({ label }) =>
    availableLocales.some(({ locale }) => nameKey(messageCatalog(locale)[label]) === key),
  );
  return template ? `recommended:${template.legacyKey}` : key;
}

/** An element after a proposal was added to it, and what that changes. What is there stays. */
export function mergeElement(
  node: FigureNode,
  proposed: ProposedElement,
  t: (key: MessageKey) => string,
  replace: readonly string[] = [],
): Merged<FigureNode> {
  const changes: ProposalChange[] = [];
  const after: FigureNode = { ...node };
  const limits = [
    ["name", "proposalName", 160],
    ["label", "proposalLabel", 160],
    ["sub", "proposalDescription", 1000],
  ] as const;
  for (const [key, field, limit] of limits) {
    const value = text(changes, key, field, node[key], cut(proposed[key] || "", limit), replace);
    if (value !== node[key]) after[key] = value as string;
  }
  const patch = sanitizeProfilePatch(proposed.profile, node.id, t);
  if (patch.fields?.length || patch.notes) {
    const current = normalizeProfile(node.profile || {}, node.id);
    const fields = [...(current.fields || [])];
    const named = ({ id, key }: ProfileField) => ({ id, key: fieldKey(key) });
    const before = changes.length;
    // What the AI names by a recommended field carries that in its id, in any language.
    const proposedName = ({ id, key }: ProfileField) => {
      const legacy = /:legacy:([a-z]+)$/.exec(id)?.[1];
      return { id, key: legacy ? `recommended:${legacy}` : fieldKey(key) };
    };
    for (const field of patch.fields || []) {
      const at = fields.findIndex((there) => isSame(named(there), proposedName(field)));
      const there = fields[at];
      const value = text(
        changes,
        `field:${there?.id ?? field.id}`,
        { name: there?.key ?? field.key },
        there?.value,
        field.value,
        replace,
      );
      if (!there) {
        if (value) fields.push(field);
      } else if (value !== there.value) fields[at] = { ...there, value: value as string };
    }
    const notes = text(changes, "notes", "proposalNotes", current.notes, patch.notes, replace);
    if (changes.length > before) {
      after.profile = { ...current, fields, ...(notes ? { notes } : {}) };
      // References and marks are positions in the notes: they do not hold in another text.
      if (notes !== current.notes) {
        after.profile.noteReferences = [];
        after.profile.noteMarks = [];
      }
    }
  }
  const aliases = filledAliases(node.aliases, proposed.aliases);
  const added = aliases.slice(node.aliases?.length || 0);
  if (added.length) {
    after.aliases = aliases;
    changes.push({
      key: "aliases",
      field: "proposalAliases",
      after: added.map((item) => item.alias).join(", "),
    });
  }
  return { after, changes };
}

/** As `mergeElement`, for a moment. */
export function mergeMoment(
  moment: TimelineMoment,
  proposed: Partial<Pick<TimelineMoment, "date" | "note">>,
  replace: readonly string[] = [],
): Merged<TimelineMoment> {
  const changes: ProposalChange[] = [];
  const date = cut(proposed.date || "", 20);
  const note = cut(proposed.note || "", 1000);
  const after = { ...moment };
  const merged = {
    date: text(changes, "date", "proposalDate", moment.date, date, replace),
    note: text(changes, "note", "proposalNote", moment.note, note, replace),
  };
  if (merged.date !== moment.date) after.date = merged.date;
  if (merged.note !== moment.note) {
    after.note = merged.note;
    delete after.noteReferences;
    delete after.noteMarks;
  }
  return { after, changes };
}

/** The element a proposal makes, without its place on the board. */
export function newElement(
  element: Extract<AssistantProposal, { kind: "create_element" }>["element"],
  id: string,
  t: (key: MessageKey) => string,
): Pick<FigureNode, "type" | "name" | "label" | "sub" | "profile" | "aliases"> {
  return {
    type: elementType(element.type),
    name: cut(element.name || t("defaultElementName"), LIMITS.name),
    label: cut(element.label || "", LIMITS.label),
    sub: cut(element.sub || "", LIMITS.sub),
    profile: sanitizeProfile(element.profile, id, t),
    aliases: sanitizeAliases(element.aliases),
  };
}

export function newMoment(
  proposed: Partial<Pick<TimelineMoment, "title" | "date" | "note">>,
  untitled: string,
): Omit<TimelineMoment, "id"> {
  return {
    title: cut(proposed.title || untitled, 160),
    ...(proposed.date ? { date: cut(proposed.date, 20) } : {}),
    ...(proposed.note ? { note: cut(proposed.note, 1000) } : {}),
  };
}

type RelationshipPatch = Extract<
  AssistantProposal,
  { kind: "set_relationship_at_moment" }
>["patch"];

/** The version of a relationship at a moment after a proposal. A version that is there is the
 * base, so what the proposal does not speak of stays, a reversed direction among it. */
export function mergeVersion(
  edge: FigureEdge,
  timeline: TimelineMoment[],
  momentId: string,
  patch: RelationshipPatch,
  replace: readonly string[] = [],
) {
  const existing = edge.versions?.find((item) => item.momentId === momentId);
  const current = relationshipStateAtMoment(edge, timeline, momentId);
  const changes: ProposalChange[] = [];
  const label = cut(patch.label || "", 160);
  // Inherited from an earlier moment it stays there; only this moment's own label is replaced.
  const own = text(changes, "label", "proposalLabel", existing?.label, label, replace);
  const version = {
    ...existing,
    momentId,
    label: own || current.label,
    active: patch.active ?? current.active,
    directed: patch.directed ?? current.directed,
    ...applyRelationshipAppearance(current.appearance, patch),
  };
  const before = {
    active: current.active,
    directed: current.directed,
    ...current.appearance,
  };
  return { after: version, changes, before };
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

function sanitizeProfile(
  profile: Record<string, unknown> | undefined,
  ownerId: string,
  t: (key: MessageKey) => string,
): Profile {
  const patch = sanitizeProfilePatch(profile, ownerId, t);
  return { ...patch, fields: patch.fields || [] };
}

function sanitizeProfilePatch(
  profile: Record<string, unknown> | undefined,
  ownerId: string,
  t: (key: MessageKey) => string,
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
  const fields = normalizeProfileFields(legacy, ownerId, (key) => {
    const template = PROFILE_FIELD_TEMPLATES.find((item) => item.legacyKey === key);
    return template ? t(template.label) : key;
  });
  if (fields.length) result.fields = fields;
  return result;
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

export function relationshipAppearance(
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

/** The names of what an answer makes, by tempId. */
export function proposedNames(proposals: AssistantProposal[]): Map<string, string> {
  return new Map(
    proposals.flatMap((proposal) => {
      const [id, name] =
        proposal.kind === "create_element"
          ? [proposal.tempId, proposal.element.name]
          : proposal.kind === "create_timeline_moment"
            ? [proposal.tempId, proposal.moment.title]
            : [];
      return id && name ? [[id, name] as const] : [];
    }),
  );
}

export function proposalLabel(
  proposal: AssistantProposal,
  state: FigureState,
  t: Translate,
  names = new Map<string, string>(),
) {
  const nodeName = (id: string) => {
    const made = names.get(id);
    return (
      state.nodes.find((node) => node.id === id)?.name ||
      (made
        ? `${t("newPrefix")}: ${made}`
        : id.startsWith("new:")
          ? id.replace("new:", `${t("newPrefix")}: `)
          : id)
    );
  };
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
