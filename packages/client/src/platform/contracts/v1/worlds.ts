import type { DamagedWorldSources, WorldInfo } from "../../../modules/story-world";

export interface WorldInfoWireV1 {
  id: string;
  title: string;
  backupUrl: string;
  updated: string;
  deletedAt?: string;
  origin?: "example";
  preview?: true;
  purgeStarted?: true;
  damaged?: true;
  restorable?: boolean;
  held?: true;
}

export function decodeWorldInfoV1(value: unknown): WorldInfo {
  const wire = requireWorldInfo(value);
  return {
    id: wire.id,
    title: wire.title,
    backupUrl: wire.backupUrl,
    updated: wire.updated,
    ...(wire.origin ? { origin: wire.origin } : {}),
    ...(wire.preview ? { preview: wire.preview } : {}),
    ...(wire.damaged ? { damaged: wire.damaged, restorable: wire.restorable === true } : {}),
    ...(wire.held ? { held: wire.held } : {}),
  };
}

export function decodeTrashedWorldInfoV1(value: unknown): WorldInfo & { deletedAt: string } {
  const wire = requireWorldInfo(value);
  if (
    typeof wire.deletedAt !== "string" ||
    !wire.deletedAt.trim() ||
    Number.isNaN(Date.parse(wire.deletedAt))
  ) {
    throw new TypeError("Invalid trashed world wire value");
  }
  return {
    ...decodeWorldInfoV1(wire),
    deletedAt: wire.deletedAt,
    ...(wire.purgeStarted ? { purgeStarted: wire.purgeStarted } : {}),
  };
}

function requireWorldInfo(value: unknown): WorldInfoWireV1 {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Invalid world wire value");
  }
  const wire = value as Partial<WorldInfoWireV1>;
  if (
    typeof wire.id !== "string" ||
    typeof wire.title !== "string" ||
    typeof wire.backupUrl !== "string" ||
    typeof wire.updated !== "string" ||
    (wire.deletedAt !== undefined &&
      (typeof wire.deletedAt !== "string" || Number.isNaN(Date.parse(wire.deletedAt)))) ||
    // The only origin there is; anything else is a server this client does not know.
    (wire.origin !== undefined && wire.origin !== "example") ||
    (wire.preview !== undefined && wire.preview !== true) ||
    (wire.purgeStarted !== undefined && wire.purgeStarted !== true) ||
    (wire.damaged !== undefined && wire.damaged !== true) ||
    (wire.restorable !== undefined && typeof wire.restorable !== "boolean") ||
    (wire.held !== undefined && wire.held !== true)
  ) {
    throw new TypeError("Invalid world wire value");
  }
  return wire as WorldInfoWireV1;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function strings<K extends string>(value: unknown, keys: readonly K[]): Record<K, string> {
  if (!isRecord(value) || !keys.every((key) => typeof value[key] === "string")) {
    throw new TypeError("Invalid damaged world source");
  }
  return Object.fromEntries(keys.map((key) => [key, value[key]])) as Record<K, string>;
}

/** The answer of GET /api/backups/damaged (T-439-2), contract version 2 (`kind`, T-565). */
export function decodeDamagedWorldSourcesV2(value: unknown): DamagedWorldSources {
  if (!isRecord(value) || typeof value.title !== "string") {
    throw new TypeError("Invalid damaged world sources");
  }
  if (!Array.isArray(value.versions) || !Array.isArray(value.local)) {
    throw new TypeError("Invalid damaged world sources");
  }
  if (typeof value.historyAvailable !== "boolean") {
    throw new TypeError("Invalid damaged world sources");
  }
  const result: DamagedWorldSources = {
    title: value.title,
    versions: value.versions.map((entry) => {
      const version = strings(entry, ["id", "created", "message", "kind"] as const);
      const { kind } = version;
      if (kind !== "automatic" && kind !== "manual") {
        throw new TypeError("Invalid damaged world source");
      }
      return { ...version, kind };
    }),
    historyAvailable: value.historyAvailable,
    local: value.local.map((entry) => {
      const named = strings(entry, ["name", "created"] as const);
      const size = isRecord(entry) && typeof entry.size === "number" ? entry.size : 0;
      return { ...named, size };
    }),
  };
  if (value.remote !== undefined) {
    const remote = value.remote;
    if (!isRecord(remote) || typeof remote.endpoint !== "string") {
      throw new TypeError("Invalid damaged world sources");
    }
    if (typeof remote.available !== "boolean" || !Array.isArray(remote.snapshots)) {
      throw new TypeError("Invalid damaged world sources");
    }
    result.remote = {
      endpoint: remote.endpoint,
      available: remote.available,
      snapshots: remote.snapshots.map((entry) =>
        strings(entry, ["id", "created", "title"] as const),
      ),
    };
  }
  return result;
}
