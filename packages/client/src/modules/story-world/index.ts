import "./StoryGraph.css";

export { countBoardElements } from "./figures/figureCanvasModel";
export { authoredFigureLabel } from "./figures/figureLabel";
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
export { ExamplePreviewNotice } from "./worlds/ExamplePreviewNotice";
export { WorldDamagedNotice } from "./worlds/WorldDamagedNotice";
export type { DamagedWorldActions } from "./worlds/DamagedWorldEntry";
export { WorldGate } from "./worlds/WorldGate";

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
