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

export type WorkspaceLayout = {
  navigationOpen: boolean;
  inspectorOpen: boolean;
  sidebarWidth: number;
  inspectorWidth: number;
};
