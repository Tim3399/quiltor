import type { Manuscript } from "../manuscript";
import type { FigureState } from "../story-world";
import type { StoryboardState } from "../storyboard";

export interface BackupStatus {
  ok: true;
  endpoint?: string | null;
  changes: string[];
  changeCount: number;
  suggestedMessage: string;
  lastSuccessfulTransfer: string | null;
  transferredSnapshotId: string | null;
}

export interface BackupStorageLocation {
  /** Both paths are empty on a hosted server, which does not name its folders. */
  databasePath: string;
  backupDirectory: string;
  lastSuccessfulBackup: string | null;
  scope: "application-host";
  canOpenFolder: false;
  /** Absent when the server predates the field; the explanatory sentence then stays out. */
  intervalSeconds?: number;
  keep?: number;
}

export interface BackupPreviewDocuments {
  manuscript: Manuscript;
  figures: FigureState;
  storyboards: StoryboardState;
}
