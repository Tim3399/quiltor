import { render } from "@testing-library/react";
import { type ReactNode, useEffect } from "react";
import { vi } from "vitest";
import { I18nProvider } from "../../i18n";
import type { Manuscript } from "../../modules/manuscript";
import { ApplicationGatewayError, quiltorClient } from "../../platform";
import { App } from "../Application";
import type { LoadedWorldDocuments, WorldBinding } from "../world/useWorldSession";
import type { useHistoryState } from "./useHistoryState";

/**
 * What the tests of the app share. A `vi.mock` factory may name these only inside the
 * functions it returns: the factory runs before the imports of a test file are ready.
 */

export function renderApp() {
  return render(
    <I18nProvider>
      <App />
    </I18nProvider>,
  );
}

export const themeStub = () => ({
  theme: "light",
  preference: "light",
  setPreference: vi.fn(),
  toggleTheme: vi.fn(),
});

/** The capabilities of a server with accounts and device sync. */
export const capabilitiesStub = (more: Record<string, boolean> = {}) => ({
  instance: { multiUser: true, signOut: true, deviceSync: true, ...more },
  user: {},
  known: true,
  refresh: vi.fn(),
});

export function documents(body: string): LoadedWorldDocuments {
  return {
    manuscript: { chapters: [{ id: "chapter-1", title: "Eins", body, note: "" }] },
    figures: { nodes: [], edges: [] },
    storyboards: { boards: [], nodes: [], edges: [] },
    orphanedMentions: 0,
  };
}

/** The world session of "world-a", which loads the chapter "Anfang" once. */
export function useOpenedWorld(
  load: (documents: LoadedWorldDocuments, binding: WorldBinding) => void,
) {
  useEffect(() => {
    load(documents("Anfang"), { worldId: "world-a", generation: 1, source: "url" });
  }, [load]);
}

export type TypingSurfaceProps = {
  manuscript: Manuscript;
  manuscriptHistory: ReturnType<typeof useHistoryState<Manuscript>>;
  documentsReady: boolean;
  /** Shown after the chapter, once the documents are there. */
  children?: ReactNode;
};

/** Stands in for the workspace: a click on the first chapter's text types a "+" into it. */
export function TypingSurface({
  manuscript,
  manuscriptHistory,
  documentsReady,
  children,
}: TypingSurfaceProps) {
  return documentsReady ? (
    <>
      <button
        type="button"
        data-epoch={manuscriptHistory.epoch}
        onClick={() =>
          manuscriptHistory.change({
            ...manuscript,
            chapters: [{ ...manuscript.chapters[0], body: `${manuscript.chapters[0].body}+` }],
          })
        }
      >
        {manuscript.chapters[0].body}
      </button>
      {children}
    </>
  ) : (
    <p role="status" data-epoch={manuscriptHistory.epoch}>
      Kapitel lädt …
    </p>
  );
}

export const saved = { ok: true as const, zeit: "2026-11-07T10:00:00Z", revision: 9 };

/** Unsaved text as a draft keeps it. */
export const DRAFT = {
  chapters: [{ id: "chapter-1", title: "Eins", body: "Entwurf", note: "" }],
};

export const ended = () =>
  new ApplicationGatewayError("Bitte melde dich an, um fortzufahren.", "auth.unauthenticated", {
    category: "unauthorized",
  });

/**
 * A server one revision ahead of the loaded manuscript, whose story world and storyboards
 * save. What the manuscript's save does is for each test to say.
 */
export function mockServerAhead() {
  const application = quiltorClient.application;
  vi.spyOn(application.storyWorld, "save").mockResolvedValue(saved);
  vi.spyOn(application.storyboards, "save").mockResolvedValue(saved);
  vi.spyOn(application.manuscript, "revision").mockReturnValue(4);
  vi.spyOn(application.manuscript, "peek").mockResolvedValue({
    document: documents("Serverstand").manuscript,
    revision: 5,
  });
  vi.spyOn(application.storyWorld, "peek").mockResolvedValue({
    document: { nodes: [], edges: [] },
    revision: 1,
  });
  vi.spyOn(application.storyboards, "peek").mockResolvedValue({
    document: { boards: [], nodes: [], edges: [] },
    revision: 1,
  });
}
