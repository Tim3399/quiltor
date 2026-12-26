import { describe, expect, it } from "vitest";
import type { DamagedWorldSources } from "../../../modules/story-world";
import { decodeDamagedWorldSourcesV1, decodeWorldInfoV1 } from "./worlds";

const sources: DamagedWorldSources = {
  title: "Kaputte Welt",
  versions: [
    { id: "v1", created: "2026-08-20T10:00:00", message: "Vor dem Umzug", kind: "manual" },
  ],
  historyAvailable: true,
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

  it("keeps the mark of a world another program holds and refuses a wrong one (T-522)", () => {
    const wire = { id: "h", title: "Gehalten", backupUrl: "", updated: "x", held: true };
    expect(decodeWorldInfoV1(wire)).toEqual(wire);
    expect(() => decodeWorldInfoV1({ ...wire, held: false })).toThrow();
  });

  it("reads the sources and refuses a malformed answer", () => {
    expect(decodeDamagedWorldSourcesV1({ ok: true, ...sources })).toEqual(sources);
    expect(() => decodeDamagedWorldSourcesV1({ title: "x", versions: [{}], local: [] })).toThrow();
  });

  it("keeps whether the history could be read and requires it", () => {
    const unread = { ...sources, versions: [], historyAvailable: false };
    expect(decodeDamagedWorldSourcesV1({ ok: true, ...unread })).toEqual(unread);
    const { historyAvailable: _, ...without } = sources;
    expect(() => decodeDamagedWorldSourcesV1({ ok: true, ...without })).toThrow();
    expect(() => decodeDamagedWorldSourcesV1({ ...sources, historyAvailable: "no" })).toThrow();
    expect(() =>
      decodeDamagedWorldSourcesV1({ ...sources, remote: { endpoint: "e", available: "no" } }),
    ).toThrow();
  });
});
