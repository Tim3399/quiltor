import "./StoryGraph.css";

export { countBoardElements } from "./figures/figureCanvasModel";
export { authoredFigureLabel } from "./figures/figureLabel";
export { FIGURE_KIND_ICON, FIGURE_KINDS } from "./figures/figureTypes";
export { PROFILE_FIELD_TEMPLATES } from "./figures/profileFields";
export { kindLabel } from "./figures/relationships";
export type {
  DamagedWorldSource,
  DamagedWorldSources,
  FigureEdge,
  FigureKind,
  FigureNode,
  FigureState,
  Profile,
  ProfileField,
  TimelineMoment,
  TimeSystem,
  WorldInfo,
} from "./model";
export { LEGACY_PROFILE_FIELD_KEYS, normalizeProfile, normalizeProfileFields } from "./profile";
export { StoryNodeFavouritesScene } from "./StoryNodeFavouritesScene";
export { canonicalTimelineOrder, insertTimelineMoment } from "./timeline/order";
export { momentBoundaryTimeLabel, momentTimeLabel } from "./timeline/timelinePresentation";
export { normalizeTimeSystem } from "./timeline/timeSystem";
export type { DamagedWorldActions } from "./worlds/DamagedWorldEntry";
export { ExamplePreviewNotice } from "./worlds/ExamplePreviewNotice";
export { WorldDamagedNotice } from "./worlds/WorldDamagedNotice";
export { WorldGate } from "./worlds/WorldGate";
export { WorldRenameDialog } from "./worlds/WorldRenameDialog";

/** For `apps/design-gallery` only; loaded on demand so no part of it reaches the application. */
export const loadTimelineFormScene = () => import("./timeline/TimelineFormScene");

export const loadFigureWorkspace = () =>
  import("./figures/FigureWorkspace").then(({ FigureWorkspace }) => ({
    default: FigureWorkspace,
  }));

export const loadTimelineWorkspace = () =>
  import("./timeline/TimelineWorkspace").then(({ TimelineWorkspace }) => ({
    default: TimelineWorkspace,
  }));

export const loadPlacesWorkspace = () =>
  import("./places/PlacesWorkspace").then(({ PlacesWorkspace }) => ({
    default: PlacesWorkspace,
  }));
