import { isRecord } from "../../shared/isRecord";
import type { CloudSyncStatus, SynchronizationGateway, SyncTarget } from "../application";
import { decodeManuscriptV1 } from "../contracts/v1/manuscript";
import { decodeStoryboardsV1 } from "../contracts/v1/storyboards";
import { decodeStoryWorldV1 } from "../contracts/v1/storyWorld";
import {
  type HttpApplicationState,
  invalidResponse,
  postJson,
  requestJson,
  withWorldBody,
  withWorldQuery,
} from "./request";

function record(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) invalidResponse();
  return value;
}

const digest = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const count = (value: unknown): value is number =>
  Number.isSafeInteger(value) && Number(value) >= 0;
const date = (value: unknown) =>
  value === null ||
  (typeof value === "string" && /(?:Z|\+00:00)$/.test(value) && !Number.isNaN(Date.parse(value)));

function decodeCloudSyncStatus(value: unknown): CloudSyncStatus {
  const wire = record(value);
  const remote = record(wire.remote);
  if (
    wire.ok !== true ||
    typeof wire.configured !== "boolean" ||
    typeof wire.endpoint !== "string" ||
    wire.mode !== "manual" ||
    !["unconfigured", "unlinked", "synced", "local-pending", "remote-pending", "conflict"].includes(
      String(wire.state),
    ) ||
    typeof wire.localFingerprint !== "string" ||
    (wire.configured && !digest(wire.localFingerprint)) ||
    (wire.baseGeneration !== null && !count(wire.baseGeneration)) ||
    !count(remote.generation) ||
    (remote.snapshotId !== null && !digest(remote.snapshotId)) ||
    !date(wire.lastSyncedAt) ||
    (remote.generation === 0) !== (remote.snapshotId === null) ||
    (!wire.configured && wire.state !== "unconfigured") ||
    (wire.configured && wire.state === "unconfigured")
  )
    invalidResponse();
  if (wire.account !== undefined) {
    const account = record(wire.account);
    if (
      typeof account.accountId !== "string" ||
      !account.accountId ||
      !["read-write", "read-only"].includes(String(account.access)) ||
      !count(account.usedBytes) ||
      (account.limitBytes !== null && !count(account.limitBytes)) ||
      !date(account.deleteAfter)
    )
      invalidResponse();
  }
  return wire as CloudSyncStatus;
}

function decodeSyncTarget(value: unknown): SyncTarget {
  const wire = record(value);
  const text = (field: unknown) => typeof field === "string" && field.length <= 2048;
  if (
    wire.ok !== true ||
    !["world", "operator", "none"].includes(String(wire.source)) ||
    !text(wire.backupUrl) ||
    !text(wire.worldUrl) ||
    !text(wire.operatorUrl) ||
    wire.backupUrl !== (wire.worldUrl || wire.operatorUrl) ||
    wire.source !== (wire.worldUrl ? "world" : wire.operatorUrl ? "operator" : "none")
  )
    invalidResponse();
  return {
    ok: true,
    backupUrl: wire.backupUrl as string,
    source: wire.source as SyncTarget["source"],
    worldUrl: wire.worldUrl as string,
    operatorUrl: wire.operatorUrl as string,
  };
}

export function createSynchronizationHttpGateway(
  state: HttpApplicationState,
): SynchronizationGateway {
  return {
    status: async () =>
      decodeCloudSyncStatus(await requestJson(withWorldQuery(state, "/api/sync"))),
    preview: async () => {
      const wire = record(await requestJson(withWorldQuery(state, "/api/sync/preview")));
      if (
        wire.ok !== true ||
        !count(wire.generation) ||
        wire.generation === 0 ||
        !digest(wire.snapshotId)
      )
        invalidResponse();
      const documents = record(wire.documents);
      try {
        return {
          ok: true,
          generation: wire.generation,
          snapshotId: wire.snapshotId,
          documents: {
            manuscript: decodeManuscriptV1(documents.manuscript).document,
            figures: decodeStoryWorldV1(documents.figures).document,
            storyboards: decodeStoryboardsV1(documents.storyboards).document,
          },
        };
      } catch {
        return invalidResponse();
      }
    },
    target: async () =>
      decodeSyncTarget(await requestJson(withWorldQuery(state, "/api/sync/target"))),
    setTarget: async (backupUrl) =>
      decodeSyncTarget(await postJson(withWorldQuery(state, "/api/sync/target"), { backupUrl })),
    synchronize: async (request) => {
      const wire = record(await postJson("/api/sync", withWorldBody(state, request)));
      if (
        wire.ok !== true ||
        typeof wire.reloadRequired !== "boolean" ||
        (wire.localSnapshotId !== undefined && !digest(wire.localSnapshotId)) ||
        (wire.warnings !== undefined &&
          (!Array.isArray(wire.warnings) ||
            wire.warnings.some((warning) => warning !== "sync.state_not_saved")))
      )
        invalidResponse();
      return {
        ok: true,
        status: decodeCloudSyncStatus(wire.status),
        reloadRequired: wire.reloadRequired,
        ...(wire.localSnapshotId === undefined
          ? {}
          : { localSnapshotId: wire.localSnapshotId as string }),
        ...(wire.warnings === undefined
          ? {}
          : { warnings: wire.warnings as Array<"sync.state_not_saved"> }),
      };
    },
  };
}
