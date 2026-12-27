export type Workspace = "text" | "figures" | "timeline" | "places" | "storyboard";

export type TextSearchTarget = {
  query: string;
  from: number;
  to: number;
};

export type WorkspaceTarget = {
  workspace: Workspace;
  id: string;
  textSearch?: TextSearchTarget;
  /** The text of a cited passage: the chapter opens at it (T-432). */
  passage?: string;
};

export type ViewportMode = "wide" | "regular" | "compact";

/** The mode of the window as wide as it is now. */
export const currentViewportMode = (): ViewportMode =>
  innerWidth < 720 ? "compact" : innerWidth < 1100 ? "regular" : "wide";

export type WorkspaceLayout = {
  navigationOpen: boolean;
  inspectorOpen: boolean;
  sidebarWidth: number;
  inspectorWidth: number;
};
