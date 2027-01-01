import { afterEach, describe, expect, it, vi } from "vitest";
import { response } from "../../test/response";
import type { PlatformGateway } from "../PlatformGateway";
import { createHttpApplicationGateway } from "./createHttpApplicationGateway";

const WORLD_ID = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

const platform: PlatformGateway = {
  secrets: {
    setHolder: () => undefined,
    subscribe: () => () => undefined,
    get: () => null,
    set: () => undefined,
    remembered: () => false,
    remove: () => undefined,
    endSession: () => undefined,
  },
  preferences: {
    get: () => null,
    set: () => undefined,
    remove: () => undefined,
    setDurable: () => false,
    keys: () => [],
  },
  clipboard: { writeText: async () => undefined },
  externalNavigation: { open: async () => true },
  files: { save: async () => ({ status: "saved" }) },
  session: { openCode: async () => null, reopensInPlace: () => false },
};

afterEach(() => vi.unstubAllGlobals());

describe("HTTP application composition", () => {
  it("exposes every application port and shares selected-world state between adapters", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        response({
          ok: true,
          endpoint: null,
          changes: [],
          changeCount: 0,
          suggestedMessage: "Sicherung",
          lastSuccessfulTransfer: null,
          transferredSnapshotId: null,
        }),
      )
      .mockResolvedValueOnce(response({ ok: true, commits: [] }));
    vi.stubGlobal("fetch", fetchMock);
    const application = createHttpApplicationGateway(platform);

    expect(Object.keys(application).sort()).toEqual(
      [
        "assistant",
        "backup",
        "capabilities",
        "documents",
        "history",
        "identity",
        "manuscript",
        "manuscriptImport",
        "metadata",
        "placeMaps",
        "projectTransfer",
        "storyWorld",
        "storyboards",
        "synchronization",
        "worlds",
        "writingAssistance",
      ].sort(),
    );
    expect(application.projectTransfer.exportProject).toEqual(expect.any(Function));
    expect(application.projectTransfer.preview).toEqual(expect.any(Function));
    expect(application.projectTransfer.importProject).toEqual(expect.any(Function));
    expect(application.manuscriptImport.createRequestId).toEqual(expect.any(Function));
    expect(application.manuscriptImport.preview).toEqual(expect.any(Function));
    expect(application.manuscriptImport.importManuscript).toEqual(expect.any(Function));

    application.worlds.select(WORLD_ID);
    await application.backup.status();
    await application.history.log();

    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      `/api/backup?world=${WORLD_ID}`,
      `/api/history?world=${WORLD_ID}`,
    ]);
  });
});
