import { describe, expect, it } from "vitest";
import type { DamagedWorldSources } from "../../../modules/story-world";
import { decodeDamagedWorldSourcesV1, decodeWorldInfoV1 } from "./worlds";

const sources: DamagedWorldSources = {
  title: "Kaputte Welt",
  versions: [{ id: "v1", created: "2026-08-20T10:00:00", message: "Vor dem Umzug" }],
  local: [{ name: "backup-1.sqlite3", created: "2026-08-21T10:00:00", size: 4096 }],
};

describe("The wire of a damaged world", () => {
  it("keeps the marks and refuses wrong ones", () => {
    const wire = {
      id: "d",
      title: "",
      backupUrl: "",
      updated: "x",
      damaged: true,
      restorable: false,
    };
    expect(decodeWorldInfoV1(wire)).toMatchObject({ damaged: true, restorable: false });
    expect(() => decodeWorldInfoV1({ ...wire, damaged: "yes" })).toThrow();
    expect(() => decodeWorldInfoV1({ ...wire, restorable: 1 })).toThrow();
  });

  it("reads the sources and refuses a malformed answer", () => {
    expect(decodeDamagedWorldSourcesV1({ ok: true, ...sources })).toEqual(sources);
    expect(() => decodeDamagedWorldSourcesV1({ title: "x", versions: [{}], local: [] })).toThrow();
    expect(() =>
      decodeDamagedWorldSourcesV1({ ...sources, remote: { endpoint: "e", available: "no" } }),
    ).toThrow();
  });
});
