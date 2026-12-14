export type { SnapshotInfo } from "./model";
export { snapshotName } from "./snapshotName";
export type { VersionsOpenOptions } from "./VersionsDialog";
export {
  diffVersion,
  type VersionDiffProjection,
} from "./versionDiff";

export const loadVersionsDialog = () =>
  import("./VersionsDialog").then(({ VersionsDialog }) => ({ default: VersionsDialog }));
