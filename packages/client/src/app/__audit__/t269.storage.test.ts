/**
 * T-269 check 5.6 (implementer/T-269-audit-client.md): work text in browser storage after
 * signing out. S269-6 was the assistant history outliving the sign-out; it is closed here.
 * How the history is bound to the account: modules/assistant/historyStore.test.ts.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { writeAssistantHistory } from "../../modules/assistant";
import {
  forgetAccountOnDevice,
  keepPageDraft,
  listDrafts,
  removeAllDrafts,
} from "../workspace/draftStore";
import { draftKeys, seedV1Draft } from "../workspace/draftTestSupport";

const ADA = { sub: "ada", worldId: "world-a" };
const QUESTION = [{ question: "Wer verrät Mara im dritten Kapitel?" }] as never[];

beforeEach(() => localStorage.clear());

describe("T-269 5.6 browser storage", () => {
  it("signing out removes the user's drafts", () => {
    seedV1Draft(ADA, "manuscript", { chapters: [] }, 1);
    const holder = { kind: "user" as const, sub: "ada" };
    const slot = { holder, worldId: "world-a", family: "manuscript" as const, page: "page-1" };
    expect(keepPageDraft(slot, { value: { chapters: [] } }, { isAlive: () => false })).toBe(true);
    expect(listDrafts(holder)).toHaveLength(2);
    expect(draftKeys()).toHaveLength(2);
    removeAllDrafts("ada");
    expect(draftKeys()).toEqual([]);
  });

  it("signing out also removes the assistant history of the user's worlds", () => {
    seedV1Draft(ADA, "manuscript", { chapters: [] }, 1);
    writeAssistantHistory("ada", "world-a", QUESTION);
    writeAssistantHistory("ada", "world-b", QUESTION);
    forgetAccountOnDevice("ada");
    expect(localStorage.length).toBe(0);
  });
});
