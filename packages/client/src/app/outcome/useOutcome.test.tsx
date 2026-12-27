import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useEffect, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import {
  ApplicationGatewayError,
  NetworkFailure,
  type OutcomeTracking,
  quiltorClient,
  type StoredRevisions,
} from "../../platform";
import { useLatest } from "../../shared/hooks/useLatest";
import type { DocumentFamily } from "../workspace/documentFamilies";
import { leaveField } from "./fields";
import { readStoredDocuments, type StoredDocuments } from "./loadStored";
import { useOutcome } from "./useOutcome";

const FAMILIES = ["manuscript", "figures", "storyboards"] as const;
const lost = new NetworkFailure("connection lost", new TypeError("Failed to fetch"));
const CHANGED = /Hier siehst du noch den alten/;
const UNCLEAR = /Es ist unklar, ob wiederhergestellt wurde/;
const UNSAVED = /bleiben stehen\. Vergleiche beide Fassungen/;

let own: StoredRevisions;
let stored: StoredRevisions;
/** What the three reads answer with, in the order they were asked. */
let peeked: () => Promise<StoredRevisions>;
const conflict = () =>
  new ApplicationGatewayError("other version", "revision_conflict", { category: "conflict" });

const page = {
  dirty: new Set<DocumentFamily>(),
  saving: false,
  shown: ["documents"] as unknown[],
  flush: {} as Record<DocumentFamily, ReturnType<typeof vi.fn>>,
  onConflict: vi.fn(),
  adopt: vi.fn(),
};
let tracking: OutcomeTracking;
let rerenderPage: () => void;
/** Reports text to the page as the text editor does: outside any event React knows. */
let report: (text: string) => void;

function Page() {
  const [, again] = useState(0);
  const [worldId, setWorldId] = useState("world-1");
  const [text, setText] = useState("text");
  const latestTextRef = useLatest(text);
  const saves = Object.fromEntries(
    FAMILIES.map((family) => [
      family,
      { flush: page.flush[family], isDirty: () => page.dirty.has(family) },
    ]),
  ) as unknown as Parameters<typeof useOutcome>[0]["saves"];
  const outcome = useOutcome({
    worldId,
    unsaved: page.dirty.size > 0,
    saving: () => page.saving,
    saves,
    shown: () => [...page.shown, latestTextRef.current],
    onConflict: page.onConflict,
    adopt: page.adopt,
  });
  useEffect(() => {
    rerenderPage = () => act(() => again((count) => count + 1));
    tracking = outcome;
    report = setText;
  });
  return (
    <div>
      {outcome.notice}
      {outcome.announcement}
      <button type="button" onClick={() => setWorldId("world-2")}>
        other world
      </button>
      <main className="app-workspace">
        <input aria-label="name" onBlur={() => onLeave()} />
        <input aria-label="alias" aria-invalid="false" />
        {/* biome-ignore lint/a11y/useSemanticElements: the text editor is one like this. */}
        <div role="textbox" tabIndex={0} contentEditable aria-label="text" />
      </main>
    </div>
  );
}
let onLeave: () => void;

const failed = async (reason: unknown = lost) => {
  await act(async () => {
    tracking.failed({ kind: "restore", target: "version:a" }, reason);
    await new Promise((resolve) => setTimeout(resolve, 5));
  });
};
const click = async (name: string) => {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name }));
    await new Promise((resolve) => setTimeout(resolve, 5));
  });
};
const load = () => click("Neuen Stand laden");

beforeEach(() => {
  own = { manuscript: 1, figures: 1, storyboards: 1 };
  stored = { manuscript: 2, figures: 2, storyboards: 2 };
  peeked = async () => stored;
  page.dirty.clear();
  page.saving = false;
  page.shown = ["documents"];
  for (const family of FAMILIES)
    page.flush[family] = vi.fn(async () => void page.dirty.delete(family));
  page.onConflict = vi.fn();
  page.adopt = vi.fn((documents: StoredDocuments) => {
    own = {
      manuscript: documents.manuscript.revision,
      figures: documents.figures.revision,
      storyboards: documents.storyboards.revision,
    };
  });
  onLeave = () => undefined;
  const { documents, manuscript, storyWorld, storyboards } = quiltorClient.application;
  vi.spyOn(documents, "storedRevisions").mockImplementation(async () => stored);
  vi.spyOn(manuscript, "revision").mockImplementation(() => own.manuscript);
  vi.spyOn(storyWorld, "revision").mockImplementation(() => own.figures);
  vi.spyOn(storyboards, "revision").mockImplementation(() => own.storyboards);
  const peek = (family: DocumentFamily) => async () =>
    ({ revision: (await peeked())[family], document: {} }) as never;
  vi.spyOn(manuscript, "peek").mockImplementation(peek("manuscript"));
  vi.spyOn(storyWorld, "peek").mockImplementation(peek("figures"));
  vi.spyOn(storyboards, "peek").mockImplementation(peek("storyboards"));
  render(
    <I18nProvider>
      <Page />
    </I18nProvider>,
  );
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("the message", () => {
  it("says that the outcome is unclear, with the time of the last look beside the announced part", async () => {
    stored = { ...own };
    await failed();
    const sentence = screen.getByText(UNCLEAR);
    expect(sentence).toHaveAttribute("aria-live", "polite");
    expect(sentence).not.toHaveTextContent(/letzten Prüfung/);
    const time = screen.getByText(/Bei der letzten Prüfung \(\d\d:\d\d\)/);
    expect(time).toBeVisible();
    expect(time.closest("[aria-live]")).toHaveAttribute("aria-live", "off");
    expect(screen.getByRole("button", { name: "Stand prüfen" })).toBeVisible();
  });

  it("names a changed state by itself and loads nothing for it (D-368)", async () => {
    await failed();
    expect(screen.getByText(CHANGED)).toBeVisible();
    expect(page.adopt).not.toHaveBeenCalled();
  });

  it("offers the comparison instead while something is not saved", async () => {
    page.dirty.add("manuscript");
    await failed();
    expect(screen.getByRole("alert")).toHaveTextContent(UNSAVED);
    expect(screen.queryByRole("button", { name: "Neuen Stand laden" })).toBeNull();
    page.flush.manuscript = vi.fn().mockRejectedValue(conflict());
    rerenderPage();
    await click("Fassungen vergleichen");
    expect(page.onConflict).toHaveBeenCalledWith("manuscript");
    expect(page.adopt).not.toHaveBeenCalled();
  });

  it("goes with the world", async () => {
    await failed();
    await click("other world");
    expect(screen.queryByText(CHANGED)).toBeNull();
  });

  it("offers no further look where the server cannot say (F-447-7)", async () => {
    vi.mocked(quiltorClient.application.documents.storedRevisions).mockRejectedValue(
      new ApplicationGatewayError("no route", "route_not_found", { status: 404 }),
    );
    await failed();
    expect(screen.getByText(UNCLEAR)).toHaveTextContent(/ließ sich gerade nicht prüfen/);
    expect(screen.queryByRole("button", { name: "Stand prüfen" })).toBeNull();
    expect(screen.getByRole("button", { name: "Meldung schließen" })).toBeVisible();
  });
});

describe("loading the new state", () => {
  it("shows it, says so to screen readers only, and goes on to the work", async () => {
    await failed();
    screen.getByRole("button", { name: "Neuen Stand laden" }).focus();
    await load();
    expect(page.adopt).toHaveBeenCalledOnce();
    expect(screen.queryByText(CHANGED)).toBeNull();
    expect(screen.getByText("Neuer Stand geladen.")).toHaveClass("sr-only");
    expect(tracking.loads).toBe(1);
    expect(screen.getByRole("main")).toHaveFocus();
  });

  it("saves what leaving the field gives on before it reads", async () => {
    await failed();
    onLeave = () => page.dirty.add("figures");
    screen.getByRole("textbox", { name: "name" }).focus();
    page.flush.figures = vi.fn().mockRejectedValue(conflict());
    rerenderPage();
    await load();
    expect(page.onConflict).toHaveBeenCalledWith("figures");
    expect(quiltorClient.application.storyWorld.peek).not.toHaveBeenCalled();
    expect(page.adopt).not.toHaveBeenCalled();
  });

  it("does not leave the field before the click, which a changed message would swallow", async () => {
    await failed();
    const button = screen.getByRole("button", { name: "Neuen Stand laden" });
    // False: the default, taking the focus, was prevented.
    expect(fireEvent.mouseDown(button)).toBe(false);
  });

  it("loads nothing after a save that failed for another reason", async () => {
    await failed();
    page.flush.storyboards = vi.fn().mockRejectedValue(lost);
    rerenderPage();
    await load();
    expect(page.onConflict).not.toHaveBeenCalled();
    expect(page.adopt).not.toHaveBeenCalled();
  });

  it("stops at a field that is not valid and says why (F-447-6)", async () => {
    await failed();
    const alias = screen.getByRole("textbox", { name: "alias" });
    alias.setAttribute("aria-invalid", "true");
    await load();
    expect(alias).toHaveFocus();
    expect(screen.getByText(CHANGED)).toHaveTextContent(
      "Beende zuerst die Eingabe in diesem Feld.",
    );
    expect(page.adopt).not.toHaveBeenCalled();
    alias.setAttribute("aria-invalid", "false");
    await load();
    expect(page.adopt).toHaveBeenCalledOnce();
  });

  it.each([
    [
      "a field entered meanwhile",
      () => {
        onLeave = () => page.dirty.add("figures");
        screen.getByRole("textbox", { name: "name" }).focus();
      },
    ],
    ["something typed meanwhile", () => page.dirty.add("manuscript")],
    [
      "a save underway",
      () => {
        page.saving = true;
      },
    ],
    [
      "other documents shown",
      () => {
        page.shown = ["other documents"];
      },
    ],
  ])("shows nothing over %s", async (_, meanwhile) => {
    await failed();
    peeked = async () => {
      meanwhile();
      return stored;
    };
    await load();
    expect(page.adopt).not.toHaveBeenCalled();
    expect(tracking.loads).toBe(0);
  });

  it("sees a key the page has not rendered yet (F-447-11)", async () => {
    await failed();
    peeked = async () => {
      report("text and a key");
      return stored;
    };
    await load();
    expect(page.adopt).not.toHaveBeenCalled();
  });

  it("stays locked while it loads and loads once", async () => {
    await failed();
    let finish!: () => void;
    const held = new Promise<void>((resolve) => {
      finish = resolve;
    });
    peeked = async () => {
      await held;
      return stored;
    };
    await load();
    const button = screen.getByRole("button", { name: "Neuen Stand laden" });
    expect(button).toBeDisabled();
    await act(async () => finish());
    await waitFor(() => expect(page.adopt).toHaveBeenCalledOnce());
  });

  it("says so when the state does not hold still, and offers it again", async () => {
    await failed();
    peeked = async () => ({ ...stored, figures: stored.figures + 1 });
    await load();
    expect(quiltorClient.application.manuscript.peek).toHaveBeenCalledTimes(3);
    expect(screen.getByText(CHANGED)).toHaveTextContent(
      "Der neue Stand ließ sich gerade nicht laden. Versuche es gleich noch einmal.",
    );
    expect(page.adopt).not.toHaveBeenCalled();
    peeked = async () => stored;
    await load();
    expect(page.adopt).toHaveBeenCalledOnce();
  });
});

describe("reading the three documents (counterexample A)", () => {
  it("reads again when a restore came in between", async () => {
    let reads = 0;
    peeked = async () => {
      reads += 1;
      // The first document is still the old one, the other two are read after the restore.
      const answer = stored;
      if (reads === 1) stored = { manuscript: 3, figures: 3, storyboards: 3 };
      return answer;
    };
    const documents = await readStoredDocuments();
    expect(reads).toBe(6);
    expect(documents?.manuscript.revision).toBe(3);
    expect(documents?.figures.revision).toBe(3);
  });

  it("takes no documents whose numbers changed between the two questions", async () => {
    const before = { ...stored };
    let questions = 0;
    vi.mocked(quiltorClient.application.documents.storedRevisions).mockImplementation(async () => {
      questions += 1;
      return questions === 1 ? { ...before, manuscript: 1 } : before;
    });
    expect((await readStoredDocuments())?.manuscript.revision).toBe(2);
    expect(questions).toBe(4);
  });
});

describe("leaving a field", () => {
  it("names the field an input method is still composing in", () => {
    const name = screen.getByRole("textbox", { name: "name" });
    onLeave = () => name.focus();
    name.focus();
    fireEvent.compositionStart(name);
    expect(leaveField()).toBe(name);
    fireEvent.compositionEnd(name);
    expect(leaveField()).toBeNull();
  });

  it("forgets a composition whose field lost the focus without ending it (F-447-12)", () => {
    const name = screen.getByRole("textbox", { name: "name" });
    name.focus();
    fireEvent.compositionStart(name);
    screen.getByRole("textbox", { name: "text" }).focus();
    expect(leaveField()).toBeNull();
  });

  it("leaves the text editor only to end a composition (F-447-12)", () => {
    const text = screen.getByRole("textbox", { name: "text" });
    text.focus();
    expect(leaveField()).toBeNull();
    expect(text).toHaveFocus();
    fireEvent.compositionStart(text);
    expect(leaveField()).toBeNull();
    expect(text).not.toHaveFocus();
  });
});
