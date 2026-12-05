import { act, fireEvent, render, screen } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import type { Manuscript } from "../../modules/manuscript";
import type { FigureState } from "../../modules/story-world";
import { quiltorClient } from "../../platform";
import { App } from "../Application";
import type { LoadedWorldDocuments, WorldBinding } from "../world/useWorldSession";
import type { useHistoryState } from "./useHistoryState";

// T-454: renaming a figure rewrites chapter texts. The surface is a stand-in that types and
// renames through the same callbacks the real one gets.

vi.mock("../world/useWorldSession", () => ({
  useWorldSession: (load: (documents: LoadedWorldDocuments, binding: WorldBinding) => void) => {
    useEffect(() => {
      load(
        {
          manuscript: {
            chapters: [
              {
                id: "k1",
                title: "Eins",
                body: "Mira kam.",
                note: "",
                mentions: [
                  {
                    id: "m",
                    elementId: "mira",
                    from: 0,
                    to: 4,
                    surface: "Mira",
                    source: "helper",
                    confidence: 1,
                  },
                ],
              },
            ],
          },
          figures: {
            nodes: [{ id: "mira", x: 0, y: 0, name: "Mira" }],
            edges: [],
          },
          storyboards: { boards: [], nodes: [], edges: [] },
          orphanedMentions: 0,
        },
        { worldId: "world-a", generation: 1, source: "url" },
      );
    }, [load]);
    return {
      worlds: [],
      world: { id: "world-a", title: "Welt" },
      close: vi.fn(),
      isSelected: () => true,
    };
  },
}));
vi.mock("../shell/useShellStatus", () => ({
  useShellStatus: () => ({ account: { email: "author@example.org" }, logout: vi.fn() }),
}));
vi.mock("../shell/useTheme", () => ({
  useTheme: () => ({
    theme: "light",
    preference: "light",
    setPreference: vi.fn(),
    toggleTheme: vi.fn(),
  }),
}));

vi.mock("./WorkspaceSurface", () => ({
  WorkspaceSurface: ({
    manuscript,
    figures,
    manuscriptHistory,
    onFiguresChange,
  }: {
    manuscript: Manuscript;
    figures: FigureState;
    manuscriptHistory: ReturnType<typeof useHistoryState<Manuscript>>;
    onFiguresChange: (figures: FigureState) => void;
  }) => (
    <>
      <output aria-label="text" data-epoch={manuscriptHistory.epoch}>
        {manuscript.chapters[0].body}
      </output>
      <button
        type="button"
        onClick={() =>
          manuscriptHistory.update((latest) => ({
            ...latest,
            chapters: latest.chapters.map((chapter) => ({ ...chapter, body: `${chapter.body}!` })),
          }))
        }
      >
        type
      </button>
      <button
        type="button"
        onClick={() =>
          onFiguresChange({
            ...figures,
            nodes: figures.nodes.map((node) => ({ ...node, name: "Runa" })),
          })
        }
      >
        rename
      </button>
    </>
  ),
}));

const saved = { ok: true as const, zeit: "2026-11-07T10:10:00Z", revision: 2 };

beforeEach(() => {
  const application = quiltorClient.application;
  for (const family of [application.manuscript, application.storyWorld, application.storyboards]) {
    vi.spyOn(family, "save").mockResolvedValue(saved);
    vi.spyOn(family, "saveExpected").mockResolvedValue(saved);
  }
});

afterEach(() => vi.restoreAllMocks());

describe("renaming a figure in the chapters", () => {
  it("keeps a text typed in the same moment and tells the editor that it is replaced", async () => {
    render(
      <I18nProvider>
        <App />
      </I18nProvider>,
    );
    fireEvent.click(await screen.findByText("rename"));
    const confirm = await screen.findByRole("button", { name: "Vorkommen ersetzen" });
    expect(screen.getByLabelText("text")).toHaveAttribute("data-epoch", "1");
    act(() => {
      fireEvent.click(screen.getByText("type"));
      fireEvent.click(confirm);
    });
    expect(screen.getByLabelText("text")).toHaveTextContent("Runa kam.!");
    expect(screen.getByLabelText("text")).toHaveAttribute("data-epoch", "2");
  });
});
