import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ApplicationGatewayError,
  type CloudSyncStatus,
  NetworkFailure,
  type OutcomeAttempt,
  type StoredRevisions,
} from "../../platform";
import { OutcomeCheck, type OutcomeState, outcomeView } from "./OutcomeCheck";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const lost = new NetworkFailure("connection lost", new TypeError("Failed to fetch"));
const restore: OutcomeAttempt = { kind: "restore", target: "version:a" };
const sync: OutcomeAttempt = { kind: "sync", action: "sync" };
const refused = (code: string, status: number) =>
  new ApplicationGatewayError(code, code, { status });
const revisions = (manuscript = 1, figures = 1, storyboards = 1): StoredRevisions => ({
  manuscript,
  figures,
  storyboards,
});
const status = (state: string) => ({ state }) as unknown as CloudSyncStatus;

function setup() {
  const page = { own: revisions(), saving: false };
  const started = Date.now();
  const askedAt: number[] = [];
  let underway = 0;
  let most = 0;
  let answer: () => Promise<StoredRevisions> = async () => revisions();
  const stored = vi.fn(async () => {
    askedAt.push(Date.now() - started);
    underway += 1;
    most = Math.max(most, underway);
    try {
      return await answer();
    } finally {
      underway -= 1;
    }
  });
  const syncStatus = vi.fn(async () => status("local-pending"));
  const check = new OutcomeCheck({
    stored,
    own: () => page.own,
    saving: () => page.saving,
    syncStatus,
  });
  return {
    check,
    page,
    askedAt,
    stored,
    syncStatus,
    most: () => most,
    answerWith: (next: typeof answer) => {
      answer = next;
    },
    view: (unsaved = false) => {
      const state = check.current();
      return state && outcomeView(state, page.own, unsaved);
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-12T12:00:00Z"));
});
afterEach(() => {
  vi.useRealTimers();
});

describe("when the stored state is looked at", () => {
  it("asks at once, then after 3, 8, 20 and 60 seconds, then every minute for ten minutes", async () => {
    const { check, askedAt, view } = setup();
    check.failed(restore, lost);
    await vi.advanceTimersByTimeAsync(30 * MINUTE);
    // The look at 3 s waits for the gap of five seconds after the first answer.
    expect(askedAt.map((at) => at / SECOND)).toEqual([
      0, 5, 10, 20, 60, 120, 180, 240, 300, 360, 420, 480, 540, 600,
    ]);
    expect(view()).toBe("unclear");
  });

  it("makes one question of focus, visibility and the button, five seconds after the answer", async () => {
    const { check, askedAt } = setup();
    check.failed(restore, lost);
    await vi.advanceTimersByTimeAsync(21 * SECOND);
    expect(askedAt).toHaveLength(4);
    check.nudge();
    check.ask();
    check.nudge();
    await vi.advanceTimersByTimeAsync(3 * SECOND);
    expect(askedAt).toHaveLength(4);
    await vi.advanceTimersByTimeAsync(10 * SECOND);
    expect(askedAt.slice(4)).toEqual([25 * SECOND]);
  });

  it("never asks while a question is out", async () => {
    const { check, askedAt, answerWith, most } = setup();
    answerWith(() => new Promise((resolve) => setTimeout(() => resolve(revisions()), 30 * SECOND)));
    check.failed(restore, lost);
    for (let second = 0; second < 29; second += 1) {
      check.ask();
      await vi.advanceTimersByTimeAsync(SECOND);
    }
    expect(askedAt).toEqual([0]);
    await vi.advanceTimersByTimeAsync(7 * SECOND);
    expect(askedAt).toEqual([0, 35 * SECOND]);
    await vi.advanceTimersByTimeAsync(3 * MINUTE);
    expect(most()).toBe(1);
  });

  it("goes on after a finding, after a load and while the message is closed", async () => {
    const { check, page, stored, answerWith } = setup();
    answerWith(async () => revisions(2, 2, 2));
    check.failed(restore, lost);
    await vi.advanceTimersByTimeAsync(0);
    for (const step of [
      () => undefined,
      () => {
        page.own = revisions(2, 2, 2);
        check.loaded();
      },
      () => check.close(),
    ]) {
      step();
      const before = stored.mock.calls.length;
      await vi.advanceTimersByTimeAsync(MINUTE);
      expect(stored.mock.calls.length).toBeGreaterThan(before);
    }
  });

  it("asks nothing more once it has ended", async () => {
    const { check, stored } = setup();
    check.failed(restore, lost);
    await vi.advanceTimersByTimeAsync(0);
    check.ask();
    check.end();
    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    expect(stored).toHaveBeenCalledTimes(1);
    expect(check.current()).toBeNull();
  });

  it("drops an answer that arrives after the end or a newer attempt", async () => {
    const { check, answerWith } = setup();
    answerWith(
      () => new Promise((resolve) => setTimeout(() => resolve(revisions(9)), 10 * SECOND)),
    );
    check.failed(restore, lost);
    await vi.advanceTimersByTimeAsync(SECOND);
    check.end();
    check.failed({ kind: "restore", target: "version:b" }, lost);
    answerWith(async () => revisions());
    await vi.advanceTimersByTimeAsync(9 * SECOND);
    expect(check.current()?.found).toEqual({});
  });
});

describe("which comparison counts", () => {
  it.each(["manuscript", "figures", "storyboards"] as const)(
    "finds another revision of the %s alone",
    async (family) => {
      const { check, answerWith, view } = setup();
      answerWith(async () => ({ ...revisions(), [family]: 2 }));
      check.failed(restore, lost);
      await vi.advanceTimersByTimeAsync(0);
      expect(view()).toBe("changed");
      expect(view(true)).toBe("changed-unsaved");
    },
  );

  it("does not count while a save of the page is out, and asks again", async () => {
    const { check, page, answerWith, view } = setup();
    answerWith(async () => revisions(2));
    page.saving = true;
    check.failed(restore, lost);
    await vi.advanceTimersByTimeAsync(0);
    expect(view()).toBe("unclear");
    expect(check.current()?.checkedAt).toBeNull();
    page.saving = false;
    await vi.advanceTimersByTimeAsync(5 * SECOND);
    expect(view()).toBe("changed");
  });

  it("does not count when the answer to a save was lost while it asked", async () => {
    const { check, page, answerWith, view } = setup();
    page.saving = true;
    answerWith(async () => {
      // The page never learns the revision its own save made.
      page.saving = false;
      return revisions(2);
    });
    check.failed(restore, lost);
    await vi.advanceTimersByTimeAsync(0);
    expect(view()).toBe("unclear");
    expect(check.current()?.checkedAt).toBeNull();
  });

  it("does not count when a revision of the page moved meanwhile", async () => {
    const { check, page, answerWith, view } = setup();
    answerWith(async () => {
      page.own = revisions(2);
      return revisions(1);
    });
    check.failed(restore, lost);
    await vi.advanceTimersByTimeAsync(0);
    expect(view()).toBe("unclear");
    expect(check.current()?.checkedAt).toBeNull();
  });

  it("finds a restore that arrives only after a load (counterexample B)", async () => {
    const { check, page, answerWith, view } = setup();
    answerWith(async () => revisions(2));
    check.failed(restore, lost);
    await vi.advanceTimersByTimeAsync(0);
    page.own = revisions(2);
    check.loaded();
    expect(view()).toBeNull();
    answerWith(async () => revisions(3, 2, 2));
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(view()).toBe("changed");
  });

  it("offers the new state once the family that was not saved is (counterexample C)", async () => {
    const { check, page, answerWith, view } = setup();
    answerWith(async () => revisions(2, 2, 1));
    check.failed(restore, lost);
    await vi.advanceTimersByTimeAsync(0);
    expect(view(true)).toBe("changed-unsaved");
    page.own = revisions(3, 1, 1);
    expect(view(false)).toBe("changed");
  });

  it("is quiet at the end of the look when nothing is unclear any more", async () => {
    const { check, page, answerWith } = setup();
    answerWith(async () => revisions(2));
    check.failed(restore, lost);
    await vi.advanceTimersByTimeAsync(0);
    page.own = revisions(2);
    check.loaded();
    await vi.advanceTimersByTimeAsync(11 * MINUTE);
    expect(check.current()).toBeNull();
  });
});

describe("a look that fails", () => {
  it("says so and recovers with the next one", async () => {
    const { check, answerWith, view } = setup();
    answerWith(async () => {
      throw lost;
    });
    check.failed(restore, lost);
    await vi.advanceTimersByTimeAsync(0);
    expect(check.current()).toMatchObject({ failed: true, unsupported: false });
    expect(view()).toBe("unclear");
    answerWith(async () => revisions(2));
    await vi.advanceTimersByTimeAsync(5 * SECOND);
    expect(check.current()?.failed).toBe(false);
    expect(view()).toBe("changed");
  });

  it("ends on a server without the route (F-447-7)", async () => {
    const { check, stored, answerWith, view } = setup();
    answerWith(async () => {
      throw refused("route_not_found", 404);
    });
    check.failed(restore, lost);
    await vi.advanceTimersByTimeAsync(0);
    check.ask();
    check.nudge();
    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    expect(stored).toHaveBeenCalledTimes(1);
    expect(check.current()).toMatchObject({ failed: true, unsupported: true });
    expect(view()).toBe("unclear");
  });

  it("goes on after a 404 that names something else", async () => {
    const { check, stored, answerWith } = setup();
    answerWith(async () => {
      throw refused("world.not_found", 404);
    });
    check.failed(restore, lost);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(stored.mock.calls.length).toBeGreaterThan(1);
  });
});

describe("a closed message", () => {
  it("stays closed over the same finding and comes back with a new one", async () => {
    const { check, answerWith, view } = setup();
    check.failed(restore, lost);
    await vi.advanceTimersByTimeAsync(0);
    check.close();
    expect(view()).toBeNull();
    await vi.advanceTimersByTimeAsync(10 * SECOND);
    expect(view()).toBeNull();
    answerWith(async () => revisions(2));
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(view()).toBe("changed");
    check.close();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(view()).toBeNull();
    answerWith(async () => revisions(3));
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(view()).toBe("changed");
  });
});

describe("which failures are unclear", () => {
  it.each([
    ["a lost connection", lost, true],
    ["a 504 from in between", refused("unavailable", 504), true],
    ["an unreadable answer", refused("invalid_response", 200), true],
    ["a restore the server failed", refused("backup.restore_failed", 500), false],
    ["a refusal", refused("backup.not_found", 404), false],
  ])("%s", (_, reason, unclear) => {
    expect(setup().check.failed(restore, reason)).toBe(unclear);
  });

  it("looks without a word after a failure of the server itself", async () => {
    const { check, answerWith, view } = setup();
    check.failed(restore, refused("backup.restore_failed", 500));
    await vi.advanceTimersByTimeAsync(0);
    expect(view()).toBeNull();
    answerWith(async () => revisions(2));
    await vi.advanceTimersByTimeAsync(5 * SECOND);
    expect(view()).toBe("changed");
  });

  it("does not look after a refusal", () => {
    const { check } = setup();
    check.failed(restore, refused("backup.not_found", 404));
    expect(check.current()).toBeNull();
  });

  it("keeps an open attempt when another one is refused, and ends it with its own answer", () => {
    const { check } = setup();
    check.failed(restore, lost);
    const other: OutcomeAttempt = { kind: "restore", target: "version:b" };
    check.failed(other, refused("backup.restore_failed", 500));
    expect(check.current()).toMatchObject({ unclear: true, attempt: restore });
    check.failed(restore, refused("backup.restore_failed", 500));
    expect(check.current()?.unclear).toBe(false);
  });
});

describe("what the sync itself says", () => {
  it.each([
    ["sync", "synced", false],
    ["sync", "conflict", false],
    ["sync", "unlinked", false],
    ["sync", "local-pending", true],
    ["sync", "remote-pending", true],
    ["use-remote", "synced", false],
    ["use-remote", "conflict", true],
    ["keep-local", "conflict", true],
    ["keep-local", "unlinked", true],
  ] as const)("after %s, %s leaves it unclear: %s", async (action, state, unclear) => {
    const { check, syncStatus } = setup();
    syncStatus.mockResolvedValue(status(state));
    check.failed({ kind: "sync", action } as OutcomeAttempt, lost);
    await vi.advanceTimersByTimeAsync(0);
    expect(check.current()?.unclear).toBe(unclear);
    expect(check.current()?.syncStatus?.state).toBe(unclear ? undefined : state);
  });

  it("still names another stored state once the sync is known", async () => {
    const { check, syncStatus, answerWith, view } = setup();
    syncStatus.mockResolvedValue(status("synced"));
    answerWith(async () => revisions(2));
    check.failed(sync, lost);
    await vi.advanceTimersByTimeAsync(0);
    expect(view()).toBe("changed");
  });

  it("is asked at most every 15 seconds, one at a time, and not after a restore", async () => {
    const { check, syncStatus } = setup();
    check.failed(sync, lost);
    await vi.advanceTimersByTimeAsync(14 * SECOND);
    expect(syncStatus).toHaveBeenCalledTimes(1);
    syncStatus.mockImplementation(() => new Promise(() => undefined));
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(syncStatus).toHaveBeenCalledTimes(2);

    const other = setup();
    other.check.failed(restore, lost);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(other.syncStatus).not.toHaveBeenCalled();
  });

  it("ends only the doubt about a sync when another one is confirmed (F-447-8)", async () => {
    const { check, answerWith, view, askedAt } = setup();
    answerWith(async () => revisions(1, 2, 1));
    check.failed(sync, lost);
    await vi.advanceTimersByTimeAsync(0);
    check.synced();
    expect(check.current()?.unclear).toBe(false);
    expect(view()).toBe("changed");
    // It looks again soon, not only at the next step, and goes on after that.
    await vi.advanceTimersByTimeAsync(6 * SECOND);
    expect(askedAt.length).toBeGreaterThan(1);
    const asked = askedAt.length;
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(askedAt.length).toBeGreaterThan(asked);
  });

  it("leaves an open restore unclear when a sync is confirmed (F-447-8)", async () => {
    const { check, view } = setup();
    check.failed(restore, lost);
    await vi.advanceTimersByTimeAsync(0);
    check.synced();
    expect(view()).toBe("unclear");
  });

  it("drops a status asked for before the sync was confirmed", async () => {
    const { check, syncStatus } = setup();
    let answer!: (value: CloudSyncStatus) => void;
    syncStatus.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    check.failed(sync, lost);
    await vi.advanceTimersByTimeAsync(0);
    check.synced();
    answer(status("conflict"));
    await vi.advanceTimersByTimeAsync(0);
    expect(check.current()?.syncStatus).toBeNull();
  });

  it("leaves it unclear when the status cannot be read", async () => {
    const { check, syncStatus } = setup();
    syncStatus.mockRejectedValue(lost);
    check.failed(sync, lost);
    await vi.advanceTimersByTimeAsync(0);
    expect(check.current()?.unclear).toBe(true);
  });
});

describe("what is said (plan 3.2)", () => {
  const base: OutcomeState = {
    attempt: restore,
    unclear: true,
    checkedAt: null,
    failed: false,
    unsupported: false,
    found: {},
    closedOver: null,
    syncStatus: null,
  };
  const found = { manuscript: { stored: 2, own: 1 } };
  it.each([
    ["no comparison yet", base, false, "unclear"],
    ["no comparison yet, unsaved", base, true, "unclear"],
    ["equal", { ...base, checkedAt: 1 }, true, "unclear"],
    ["failed", { ...base, failed: true }, true, "unclear"],
    ["different", { ...base, found }, false, "changed"],
    ["different, unsaved", { ...base, found }, true, "changed-unsaved"],
    ["known and equal", { ...base, unclear: false }, false, null],
    ["known and different", { ...base, unclear: false, found }, false, "changed"],
  ] as const)("%s", (_, state, unsaved, view) => {
    expect(outcomeView(state, revisions(), unsaved)).toBe(view);
  });

  it("forgets a finding about a revision the page no longer has", () => {
    expect(outcomeView({ ...base, unclear: false, found }, revisions(2), false)).toBeNull();
  });
});
