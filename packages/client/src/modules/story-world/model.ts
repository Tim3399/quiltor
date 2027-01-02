import type {
  GraphEdgeColor,
  GraphEdgeLineStyle,
  GraphRelationshipKind,
  NoteMark,
  NoteReference,
} from "../../shared";

interface ProfileExtra {
  k: string;
  v: string;
  [key: string]: unknown;
}

export interface ProfileField {
  id: string;
  key: string;
  value: string;
  [key: string]: unknown;
}

export interface Profile {
  fields?: ProfileField[];
  /** @deprecated Legacy fixed fields remain readable until every persisted world is migrated. */
  alter?: string;
  /** @deprecated Use fields. */
  rolle?: string;
  /** @deprecated Use fields. */
  aussehen?: string;
  /** @deprecated Use fields. */
  herkunft?: string;
  /** @deprecated Use fields. */
  stimme?: string;
  notes?: string;
  noteReferences?: NoteReference[];
  noteMarks?: NoteMark[];
  /** @deprecated Legacy custom fields remain readable until every persisted world is migrated. */
  extra?: ProfileExtra[];
  [key: string]: unknown;
}

export type FigureKind = "person" | "tier" | "ort" | "organisation" | "objekt" | "konzept";

export interface EntityAlias {
  alias: string;
  source?: "manual" | "manuscript" | "assistant" | "import";
  [key: string]: unknown;
}

export interface MapScale {
  unitsPer100px: number;
  unitLabel: string;
}

export interface FigureNode {
  id: string;
  x: number;
  y: number;
  type?: FigureKind;
  label?: string;
  name: string;
  sub?: string;
  accent?: "ink" | "gold" | "rose" | "moss";
  dash?: boolean;
  pinned?: boolean;
  important?: boolean;
  diedMomentId?: string;
  profile?: Profile;
  aliases?: EntityAlias[];
  mapX?: number;
  mapY?: number;
  /**
   * Every place is also a level: opening one shows the surface inside it. These
   * describe where a place sits on its parent level and how it is drawn there.
   * All of them are optional, and a world that uses none behaves exactly as it
   * did before: one root level, nothing expanded, no picture anywhere.
   */
  parentPlaceId?: string;
  /** Position on the parent level, normalised so a resize carries it along. */
  mapU?: number;
  mapV?: number;
  /** Drawn as an area on the parent level rather than as a card. */
  mapExpanded?: boolean;
  /** Permanent presentation on the containing level; omission keeps the legacy card. */
  placeDisplay?: "card" | "pin";
  mapWidth?: number;
  mapHeight?: number;
  /** Optional backdrop for this place's own level. */
  mapImageId?: string;
  /**
   * How the picture sits inside its frame: enlarged by `mapImageZoom` around the
   * point `mapImageU`/`mapImageV`. One and centred shows the whole sheet.
   *
   * The same point decides which part of the map a collapsed card wears, so
   * choosing the telling detail once serves both views.
   */
  mapImageZoom?: number;
  mapImageU?: number;
  mapImageV?: number;
  /** What a distance measured inside this place means. */
  mapScale?: MapScale;
  [key: string]: unknown;
}

export interface FigureEdge {
  id: string;
  from: string;
  to: string;
  label?: string;
  lineStyle?: GraphEdgeLineStyle;
  relationshipKind?: GraphRelationshipKind;
  /** @deprecated Use lineStyle, relationshipKind and color independently. */
  style?: "solid" | "dashed" | "blood" | "gold";
  directed?: boolean;
  color?: GraphEdgeColor;
  fromHandle?: string;
  toHandle?: string;
  active?: boolean;
  versions?: RelationshipVersion[];
  [key: string]: unknown;
}

export interface RelationshipVersion {
  momentId: string;
  from?: string;
  to?: string;
  label?: string;
  lineStyle?: GraphEdgeLineStyle;
  relationshipKind?: GraphRelationshipKind;
  /** @deprecated Use lineStyle, relationshipKind and color independently. */
  style?: "solid" | "dashed" | "blood" | "gold";
  directed?: boolean;
  color?: GraphEdgeColor;
  active: boolean;
}

export interface TimelineMoment {
  id: string;
  title: string;
  time?: number;
  position?: number;
  precision?: "day" | "month" | "year";
  endTime?: number;
  endPrecision?: "day" | "month" | "year";
  date?: string;
  note?: string;
  noteReferences?: NoteReference[];
  noteMarks?: NoteMark[];
}

export type TimeSystemKind = "relative" | "gregorian" | "custom";
type TimeSystemUnit = "day" | "abstract";

interface CalendarMonth {
  name: string;
  shortName: string;
  dayCount: number;
  [key: string]: unknown;
}

interface CalendarWeekday {
  name: string;
  shortName: string;
  [key: string]: unknown;
}

export interface TimeSystem {
  id: string;
  name: string;
  kind: TimeSystemKind;
  unit: TimeSystemUnit;
  eraName: string;
  eraAbbreviation: string;
  epochTime: number;
  epochYear: number;
  epochMonth: number;
  epochDay: number;
  epochWeekday: number;
  displayFormat: string;
  months: CalendarMonth[];
  weekdays: CalendarWeekday[];
  [key: string]: unknown;
}

export interface PresenceEntry {
  id: string;
  elementId: string;
  placeId: string;
  momentId?: string;
}

export interface FigureState {
  nodes: FigureNode[];
  edges: FigureEdge[];
  timeline?: TimelineMoment[];
  presence?: PresenceEntry[];
  canvasSize?: { w: number; h: number };
  mapScale?: MapScale;
  timeSystem?: TimeSystem;
  [key: string]: unknown;
}

export interface WorldInfo {
  id: string;
  title: string;
  backupUrl: string;
  updated: string;
  /** "example": the world came from the example world, and stays marked for good (D-127). */
  origin?: "example";
  /** An unchanged preview of the example world; the first saved change makes it real. */
  preview?: true;
  /** In the trash, and its permanent removal began and stopped (T-435): text whole, older
   * versions and backups may be missing. Only the trash lists it. */
  purgeStarted?: true;
  /** Its file is no readable database: it cannot be opened, only restored or removed (T-439-2). */
  damaged?: true;
  /** Damaged, and there is a local backup or a version to restore it from. */
  restorable?: boolean;
  /** Another program holds its file right now: it may be opened, nothing else (T-522). */
  held?: true;
}

/** What a damaged world can be restored from; read without opening it (T-439-2). */
export interface DamagedWorldSources {
  title: string;
  versions: Array<{
    id: string;
    created: string;
    message: string;
    kind: "automatic" | "manual";
  }>;
  /** False: the history could not be read, so `versions` is empty without meaning "none". */
  historyAvailable: boolean;
  local: Array<{ name: string; created: string; size: number }>;
  /** Absent where the deployment has no backup server (D-61). */
  remote?: {
    endpoint: string;
    /** False: signed out or unreachable. */
    available: boolean;
    snapshots: Array<{ id: string; created: string; title: string }>;
  };
}

export type DamagedWorldSource = "version" | "local" | "server";
