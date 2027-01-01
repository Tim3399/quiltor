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
  kindLabel,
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
  /** By the index of a proposal left open: its entries not carried out because their place no
   * longer held what the card showed. */
  left?: Record<number, number>;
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
  t: Translate,
): FigureState {
  return applyAssistantProposalsWithResult(state, proposals, t).state;
}

/**
 * Carries out the entries the cards showed, `shown` by the index of its proposal. An entry is
 * carried out only while its place still holds the text it was shown with; one that does not is
 * counted in `left`, and its proposal stays open. Without `shown` a proposal is carried out as its
 * card would read now.
 */
export function applyAssistantProposalsWithResult(
  state: FigureState,
  proposals: AssistantProposal[],
  t: Translate,
  shown?: ReadonlyArray<readonly ProposalChange[] | undefined>,
): Required<AssistantProposalApplyResult> & { state: FigureState; changed: boolean } {
  const next: FigureState = structuredClone(state);
  const appliedIndices: number[] = [];
  const skipped: AssistantProposalApplyResult["skipped"] = [];
  const left: Record<number, number> = {};
  next.timeline ||= [];
  const before = JSON.stringify(next);
  const references = new Map<string, string>();
  const context: CarryContext = {
    t,
    names: proposedNames(proposals),
    resolve: (value, prefix = "n") => references.get(value) || referredId(value, prefix),
    refer: (tempId, id) => references.set(tempId, id),
  };
  // Only reorder proposals the author selected. Unselected dependencies must remain
  // suggestions; accepting a relationship never implicitly creates its endpoints.
  const creationRank = (proposal: AssistantProposal) =>
    proposal.kind === "create_element" || proposal.kind === "create_timeline_moment" ? 0 : 1;
  const ordered = proposals
    .map((proposal, index) => ({ proposal, index }))
    .sort((first, second) => creationRank(first.proposal) - creationRank(second.proposal));
  for (const { proposal, index } of ordered) {
    const missing = missingProposalDependency(next, proposal, context.resolve);
    if (missing) {
      skipped.push({ index, reason: missing });
      continue;
    }
    const card = shown?.[index];
    const seen = card && new Map(card.map((change) => [change.place, change]));
    let refused = 0;
    const reason = carryOut(next, proposal, context, (change) => {
      if (change.info) return false;
      const there = seen?.get(change.place);
      if (seen && (!there || there.before !== change.before)) {
        refused += 1;
        return false;
      }
      const ticks = "replace" in proposal ? proposal.replace : undefined;
      return !change.choose || ticks?.[change.place] === change.before;
    });
    if (refused) left[index] = refused;
    if (reason) skipped.push({ index, reason });
    else if (!refused) appliedIndices.push(index);
  }
  return {
    state: next,
    changed: JSON.stringify(next) !== before,
    appliedIndices: appliedIndices.sort((first, second) => first - second),
    skipped,
    left,
  };
}

type CarryContext = {
  t: Translate;
  /** The id a proposal's reference stands for. */
  resolve: ResolveId;
  /** The names of what the answer makes (`proposedNames`). */
  names: Map<string, string>;
  refer: (tempId: string, id: string) => void;
};

/** Says of one entry whether it is carried out. */
type Take = (change: ProposalChange) => boolean;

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

/** The id what a proposal refers to has, or will have once it is made. */
export const referredId = (value: string, prefix: "n" | "t" = "n") =>
  value.startsWith("new:") ? proposalId(value, prefix) : value;

/** `value` cut to `limit`, and the word for it where something went. */
function shortened(value: unknown, limit: number): { after: string; cut?: number } {
  const all = String(value || "");
  return { after: cut(all, limit), ...(characters(all) > limit ? { cut: limit } : {}) };
}

/** The other names of a proposal that are cut, as they read afterwards. */
function cutAliases(aliases: FigureNode["aliases"]): Set<string> {
  return new Set(
    (aliases || []).flatMap(({ alias }) => {
      const name = typeof alias === "string" ? alias.trim() : "";
      return characters(name) > LIMITS.name ? [cut(name, LIMITS.name)] : [];
    }),
  );
}

/** The proposed name of what is not there yet; a second one of a name has ``:again``. */
const proposed = (names: Map<string, string>, id: string) =>
  names.get(id) ?? names.get(id.replace(/:again$/, ""));

/** Every entry of a proposal against `next`, each carried out where `take` says so. This one
 * walk is what a card lists and what accepting does. */
export function carryOut(
  next: FigureState,
  proposal: AssistantProposal,
  { t, resolve, names, refer }: CarryContext,
  take: Take,
): AssistantProposalSkipReason | null {
  const timeline = next.timeline || [];
  const element = (id: string) => next.nodes.find((node) => node.id === id);
  const moment = (id: string) => timeline.find((item) => item.id === id);
  // Never an id: what is new and not accepted yet by its proposed name, what is gone as a word.
  const momentName = (value: string | undefined) =>
    value
      ? moment(resolve(value, "t"))?.title || proposed(names, value) || t("proposalGone")
      : t("proposalNoMoment");
  const yes = (value: boolean) => t(value ? "proposalYes" : "proposalNo");
  /** The entries of what is made anew, which is made whole or not at all. Also what a card says
   * of a relationship that is not there: accepting refuses that before it comes here. */
  const whole = (id: string, entries: Array<[string, ProposalChange["field"], string, number?]>) =>
    entries
      .filter(([, , after]) => after)
      .map(([key, field, after, limit]) =>
        take({ place: `${id}:${key}`, field, after, ...(limit ? { cut: limit } : {}) }),
      )
      .every(Boolean);
  /** A name or title heads the card, so it has an entry only where it is cut. */
  const sayCut = (place: string, field: MessageKey, value: unknown) => {
    const made = shortened(value, LIMITS.name);
    if (made.cut) take({ place, field, ...made, info: true });
  };

  if (proposal.kind === "create_element") {
    if (proposal.into) {
      const { into, element: added, tempId } = proposal;
      refer(tempId, into.id);
      next.nodes = next.nodes.map((node) =>
        node.id === into.id ? mergeElement(node, added, t, take) : node,
      );
      return null;
    }
    const id = proposalId(proposal.tempId, "n");
    refer(proposal.tempId, id);
    if (element(id)) return null;
    const made = newElement(proposal.element, id, t);
    const source = proposal.element;
    sayCut(`${id}:name`, "proposalName", source.name);
    const long = cutAliases(source.aliases);
    const accepted = whole(id, [
      ["type", "proposalType", kindLabel(made.type, t)],
      ["label", "proposalLabel", made.label || "", shortened(source.label, LIMITS.label).cut],
      ["sub", "proposalDescription", made.sub || "", shortened(source.sub, LIMITS.sub).cut],
      ...(made.profile?.fields || []).map((field): [string, ProposalChange["field"], string] => [
        field.id,
        { name: field.key },
        field.value,
      ]),
      ["notes", "proposalNotes", made.profile?.notes || ""],
      [
        "aliases",
        "proposalAliases",
        made.aliases?.map((item) => item.alias).join(", ") || "",
        made.aliases?.some((item) => long.has(item.alias)) ? LIMITS.name : undefined,
      ],
    ]);
    if (accepted) next.nodes = [...next.nodes, { id, ...gridPosition(next.nodes.length), ...made }];
  } else if (proposal.kind === "update_element") {
    const id = resolve(proposal.elementId);
    next.nodes = next.nodes.map((node) =>
      node.id === id ? mergeElement(node, proposal.patch, t, take) : node,
    );
  } else if (proposal.kind === "create_timeline_moment") {
    if (proposal.into) {
      const { into, moment: added, tempId } = proposal;
      refer(tempId, into.id);
      next.timeline = timeline.map((item) =>
        item.id === into.id ? mergeMoment(item, added, take) : item,
      );
      return null;
    }
    const id = proposalId(proposal.tempId, "t");
    refer(proposal.tempId, id);
    if (moment(id)) return null;
    const made = newMoment(proposal.moment, t("newMoment"));
    sayCut(`${id}:title`, "proposalTitle", proposal.moment.title);
    const { date, note } = proposal.moment;
    const accepted = whole(id, [
      ["date", "proposalDate", made.date || "", shortened(date, LIMITS.date).cut],
      ["note", "proposalNote", made.note || "", shortened(note, LIMITS.note).cut],
    ]);
    if (accepted) next.timeline = insertTimelineMoment(timeline, { id, ...made }, timeline.length);
  } else if (proposal.kind === "create_relationship") {
    const from = resolve(proposal.relationship.from),
      to = resolve(proposal.relationship.to);
    const directed = !!proposal.relationship.directed;
    // As accepting reads it, the old `style` of a stored proposal among it.
    const appearance = relationshipAppearance(proposal.relationship);
    const said = shortened(proposal.relationship.label, LIMITS.label);
    const label = said.after;
    const accepted = whole(`${from}>${to}`, [
      ["label", "proposalLabel", label, said.cut],
      ["directed", "proposalDirected", yes(directed)],
      ...(appearance.lineStyle !== "solid"
        ? ([["lineStyle", "edgeLineStyle", t(LINE[appearance.lineStyle])]] as const)
        : []),
      ...(appearance.color !== "auto"
        ? ([["color", "edgeColor", t(COLOR[appearance.color])]] as const)
        : []),
      ...(appearance.relationshipKind !== "general"
        ? ([["kinship", "kinship", yes(true)]] as const)
        : []),
    ] as Array<[string, ProposalChange["field"], string]>);
    if (from === to) return "invalid_relationship";
    const duplicate = next.edges.some((edge) =>
      directed
        ? edge.from === from && edge.to === to && !!edge.directed
        : !edge.directed &&
          new Set([edge.from, edge.to]).has(from) &&
          new Set([edge.from, edge.to]).has(to),
    );
    if (duplicate) return "relationship_exists";
    if (accepted)
      next.edges = [...next.edges, { id: uid("e"), from, to, label, directed, ...appearance }];
  } else if (proposal.kind === "set_relationship_at_moment") {
    const relationshipId = resolve(proposal.relationshipId),
      momentId = resolve(proposal.momentId, "t");
    const patch = proposal.patch;
    if (!next.edges.some((edge) => edge.id === relationshipId)) {
      const said = shortened(patch.label, LIMITS.label);
      whole(relationshipId, [["label", "proposalLabel", said.after, said.cut]]);
      return null;
    }
    next.edges = next.edges.map((edge) =>
      edge.id === relationshipId ? mergeVersion(edge, timeline, momentId, patch, t, take) : edge,
    );
  } else if (proposal.kind === "mark_deceased") {
    const elementId = resolve(proposal.elementId),
      momentId = resolve(proposal.momentId, "t");
    const old = element(elementId)?.diedMomentId;
    if (old === momentId) return null;
    const accepted = take({
      place: `${elementId}:death`,
      field: "proposalDeath",
      after: momentName(proposal.momentId),
      ...(old ? { before: momentName(old) } : {}),
    });
    if (accepted)
      next.nodes = next.nodes.map((node) =>
        node.id === elementId ? { ...node, diedMomentId: momentId } : node,
      );
  } else if (proposal.kind === "set_presence") {
    const elementId = resolve(proposal.elementId),
      placeId = resolve(proposal.placeId),
      momentId = proposal.momentId ? resolve(proposal.momentId, "t") : undefined;
    const there = (entry: { elementId: string; momentId?: string }) =>
      entry.elementId === elementId && (entry.momentId || undefined) === momentId;
    const old = next.presence?.find(there)?.placeId;
    const placeName = (id: string, value = id) =>
      element(id)?.name || proposed(names, value) || t("proposalGone");
    const accepted =
      old !== placeId &&
      take({
        place: `${elementId}@${momentId ?? ""}:place`,
        field: "proposalPlace",
        after: placeName(placeId, proposal.placeId),
        ...(old ? { before: placeName(old) } : {}),
      });
    take({
      place: `${elementId}@${momentId ?? ""}:moment`,
      field: "proposalMoment",
      after: momentName(proposal.momentId),
      info: true,
    });
    if (accepted)
      next.presence = [
        ...(next.presence || []).filter((entry) => !there(entry)),
        { id: uid("p"), elementId, placeId, ...(momentId ? { momentId } : {}) },
      ];
  } else if (proposal.kind === "arrange_elements") {
    const accepted = take({
      place: "positions",
      field: "proposalPositions",
      after: t("proposalYes"),
    });
    if (accepted) next.nodes = arrangeNodes(next.nodes, next.edges, proposal.strategy);
  }
  return null;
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
  // The contract lowers ASCII only: the key covers the author's umlauts and odd spaces.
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

/** One thing accepting a proposal does, as its card names it. */
export type ProposalChange = {
  /** What the entry is about: the field, and the thing it is a field of. A tick names it. */
  place: string;
  field: MessageKey | { name: string };
  /** What is there now and would be gone. */
  before?: string;
  after: string;
  /** A written text of the author's: replaced only on the author's tick (D-838, D-850). */
  choose?: boolean;
  /** The limit the AI's text is cut to. */
  cut?: number;
  /** Only said, nothing to carry out. */
  info?: boolean;
};

/** What a proposed text does to the one that is there: an empty one nothing, an empty place is
 * filled, a different text replaces only where ticked. */
function text(
  take: Take,
  place: string,
  field: ProposalChange["field"],
  current: string | undefined,
  proposed: string | undefined,
  limit?: number,
): string | undefined {
  const made = limit ? shortened(proposed, limit) : { after: proposed };
  const after = made.after;
  if (!after?.trim() || after === current) return current;
  const written = current?.trim() ? { before: current, choose: true } : {};
  return take({ place, field, ...made, after, ...written }) ? after : current;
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

/** An element with what `take` accepts of a proposal. What is there stays. */
function mergeElement(
  node: FigureNode,
  added: ProposedElement,
  t: (key: MessageKey) => string,
  take: Take,
): FigureNode {
  const after: FigureNode = { ...node };
  for (const key of ["name", "label", "sub"] as const) {
    const value = text(
      take,
      `${node.id}:${key}`,
      FIELD_NAMES[key],
      node[key],
      added[key],
      LIMITS[key],
    );
    if (value !== node[key]) after[key] = value as string;
  }
  const patch = sanitizeProfilePatch(added.profile, node.id, t);
  if (patch.fields?.length || patch.notes) {
    const current = normalizeProfile(node.profile || {}, node.id);
    const fields = [...(current.fields || [])];
    const named = ({ id, key }: ProfileField) => ({ id, key: fieldKey(key) });
    let written = false;
    // What the AI names by a recommended field carries that in its id, in any language.
    const proposedName = ({ id, key }: ProfileField) => {
      const legacy = /:legacy:([a-z]+)$/.exec(id)?.[1];
      return { id, key: legacy ? `recommended:${legacy}` : fieldKey(key) };
    };
    for (const field of patch.fields || []) {
      const at = fields.findIndex((there) => isSame(named(there), proposedName(field)));
      const there = fields[at];
      const value = text(
        take,
        `${node.id}:field:${proposedName(field).key}`,
        { name: there?.key ?? field.key },
        there?.value,
        field.value,
      );
      if (value === there?.value || !value) continue;
      written = true;
      if (there) fields[at] = { ...there, value };
      else fields.push(field);
    }
    const notes = text(take, `${node.id}:notes`, "proposalNotes", current.notes, patch.notes);
    if (written || notes !== current.notes) {
      after.profile = { ...current, fields, ...(notes ? { notes } : {}) };
      // References and marks are positions in the notes: they do not hold in another text.
      if (notes !== current.notes) {
        after.profile.noteReferences = [];
        after.profile.noteMarks = [];
      }
    }
  }
  const long = cutAliases(added.aliases);
  const aliases = filledAliases(node.aliases, added.aliases)
    .slice(node.aliases?.length || 0)
    .filter(({ alias }) =>
      take({
        place: `${node.id}:alias:${nameKey(alias)}`,
        field: "proposalAliases",
        after: alias,
        ...(long.has(alias) ? { cut: LIMITS.name } : {}),
      }),
    );
  if (aliases.length) after.aliases = [...(node.aliases || []), ...aliases];
  return after;
}

/** As `mergeElement`, for a moment. */
function mergeMoment(
  moment: TimelineMoment,
  added: Partial<Pick<TimelineMoment, "date" | "note">>,
  take: Take,
): TimelineMoment {
  const after = { ...moment };
  const field = (key: "date" | "note") =>
    text(take, `${moment.id}:${key}`, FIELD_NAMES[key], moment[key], added[key], LIMITS[key]);
  const date = field("date");
  const note = field("note");
  if (date !== moment.date) after.date = date;
  if (note !== moment.note) {
    after.note = note;
    delete after.noteReferences;
    delete after.noteMarks;
  }
  return after;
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

function newMoment(
  proposed: Partial<Pick<TimelineMoment, "title" | "date" | "note">>,
  untitled: string,
): Omit<TimelineMoment, "id"> {
  return {
    title: cut(proposed.title || untitled, LIMITS.title),
    ...(proposed.date ? { date: cut(proposed.date, LIMITS.date) } : {}),
    ...(proposed.note ? { note: cut(proposed.note, LIMITS.note) } : {}),
  };
}

type RelationshipPatch = Extract<
  AssistantProposal,
  { kind: "set_relationship_at_moment" }
>["patch"];

/** A relationship with what `take` accepts of a proposal for one moment. A version that is there
 * is the base, so what the proposal does not speak of stays, a reversed direction among it. */
function mergeVersion(
  edge: FigureEdge,
  timeline: TimelineMoment[],
  momentId: string,
  patch: RelationshipPatch,
  t: Translate,
  take: Take,
): FigureEdge {
  const at = edge.versions?.findIndex((item) => item.momentId === momentId) ?? -1;
  const existing = edge.versions?.[at];
  const current = relationshipStateAtMoment(edge, timeline, momentId);
  const place = (key: string) => `${edge.id}@${momentId}:${key}`;
  // Inherited from an earlier moment it stays there; only this moment's own label is replaced.
  const own = text(
    take,
    place("label"),
    "proposalLabel",
    existing?.label,
    patch.label,
    LIMITS.label,
  );
  let changed = own !== existing?.label;
  const set = (key: string, field: MessageKey, before: string, after: string) => {
    if (before === after) return false;
    const taken = take({ place: place(key), field, before, after });
    changed ||= taken;
    return taken;
  };
  const yes = (value: boolean) => t(value ? "proposalYes" : "proposalNo");
  const next = applyRelationshipAppearance(current.appearance, patch);
  const flag = (key: "active" | "directed", field: MessageKey) => {
    const value = patch[key] ?? current[key];
    return set(key, field, yes(current[key]), yes(value)) ? value : current[key];
  };
  const active = flag("active", "proposalActive");
  const directed = flag("directed", "proposalDirected");
  const old = current.appearance;
  const appearance = { ...old };
  if (set("lineStyle", "edgeLineStyle", t(LINE[old.lineStyle]), t(LINE[next.lineStyle])))
    appearance.lineStyle = next.lineStyle;
  if (set("color", "edgeColor", t(COLOR[old.color]), t(COLOR[next.color])))
    appearance.color = next.color;
  if (
    set(
      "kinship",
      "kinship",
      yes(old.relationshipKind === "kinship"),
      yes(next.relationshipKind === "kinship"),
    )
  )
    appearance.relationshipKind = next.relationshipKind;
  if (!changed) return edge;
  const version = {
    ...existing,
    momentId,
    label: own || current.label,
    active,
    directed,
    ...appearance,
  };
  const versions = [...(edge.versions || [])];
  if (existing) versions[at] = version;
  else versions.push(version);
  return { ...edge, versions };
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
        key: cut(candidate.key, LIMITS.name),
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
    const alias = typeof item?.alias === "string" ? cut(item.alias.trim(), LIMITS.name) : "";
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
    const made = proposed(names, id);
    return (
      state.nodes.find((node) => node.id === id)?.name ||
      (made
        ? `${t("newPrefix")}: ${made}`
        : id.startsWith("new:")
          ? id.replace("new:", `${t("newPrefix")}: `)
          : t("proposalGone"))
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
