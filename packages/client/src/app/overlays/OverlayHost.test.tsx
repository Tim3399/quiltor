import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { type ComponentProps, StrictMode, Suspense } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import { quiltorClient } from "../../platform";
import { CapabilitiesProvider, type InstanceCapabilities } from "../../shared/capabilities";
import { OverlayHost } from "./OverlayHost";
import { OverlayWaiting } from "./OverlayWaiting";

// T-421: a world opened with a job still running mounts the assistant drawer closed, so the
// conversation takes the job up again without the assistant being opened.

const drawer = vi.hoisted(() => ({
  mounted: vi.fn<(props: { open: boolean; accountSub?: string | null }) => void>(),
  load: vi.fn<() => Promise<unknown>>(),
}));

const dialogs = vi.hoisted(() => {
  const load = (name: string) => {
    let arrive = () => {};
    const loaded = new Promise<{ default: () => string }>((resolve) => {
      arrive = () => resolve({ default: () => name });
    });
    return { name, load: vi.fn(() => loaded), arrive: () => arrive() };
  };
  return { palette: load("Suche"), versions: load("Versionen"), goals: load("Schreibziele") };
});

vi.mock("../../modules/search", () => ({ loadSearchDialog: dialogs.palette.load }));
vi.mock("../../modules/history", async (original) => ({
  ...(await original<typeof import("../../modules/history")>()),
  loadVersionsDialog: dialogs.versions.load,
}));
vi.mock("../../modules/manuscript", async (original) => ({
  ...(await original<typeof import("../../modules/manuscript")>()),
  loadWritingGoalsDialog: dialogs.goals.load,
}));
vi.mock("../../modules/assistant", async (original) => ({
  ...(await original<typeof import("../../modules/assistant")>()),
  loadAssistantDrawer: () => drawer.load(),
}));

const INSTANCE: InstanceCapabilities = {
  multiUser: false,
  signOut: false,
  deviceSync: true,
  clientAi: true,
};
const running = [{ id: "e", question: "?", applied: [], jobId: "job-1" }];
let stored: Map<string, string>;

beforeEach(() => {
  drawer.mounted.mockReset();
  drawer.load.mockReset().mockResolvedValue({
    default: (props: { open: boolean; accountSub?: string | null }) => {
      drawer.mounted(props);
      return null;
    },
  });
  stored = new Map();
  vi.spyOn(quiltorClient.platform.preferences, "get").mockImplementation(
    (key) => stored.get(key) ?? null,
  );
  vi.spyOn(quiltorClient.platform.preferences, "remove").mockImplementation((key) => {
    stored.delete(key);
  });
});

afterEach(() => vi.restoreAllMocks());

function host({
  instance = INSTANCE,
  ...props
}: { instance?: InstanceCapabilities | null } & Partial<ComponentProps<typeof OverlayHost>> = {}) {
  const none = vi.fn();
  return (
    <I18nProvider>
      <CapabilitiesProvider value={instance}>
        <Suspense fallback={<p>Alles lädt</p>}>
          <p>Arbeitsbereich</p>
          <textarea aria-label="Text" />
          <OverlayHost
            overlay={null}
            versions={{ id: 0, tab: "versions", focusNote: false }}
            onCloseOverlay={none}
            assistantOpen={false}
            assistantEverOpened={false}
            onCloseAssistant={none}
            worldId="welt"
            manuscript={{ chapters: [] } as never}
            currentChapterId=""
            figures={{ nodes: [], edges: [] }}
            storyboards={{ boards: [], nodes: [], edges: [] } as never}
            onAssistantFiguresChange={none}
            onShowFigures={none}
            today="2026-03-29"
            garden={{} as never}
            onChangeGardenMinimum={none}
            onNavigate={none}
            onWorkspace={none}
            onTarget={none}
            onCommand={none}
            flushAll={none}
            onDocumentsReplaced={none}
            pendingRename={null}
            onManuscriptReplace={none}
            onManuscriptUpdate={none}
            onCloseRename={none}
            onShowSetAside={none}
            onOpenChapterTrash={none}
            {...props}
          />
        </Suspense>
      </CapabilitiesProvider>
    </I18nProvider>
  );
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

it("loads the dialogs ahead, but not while the page is still being built", () => {
  vi.useFakeTimers();
  try {
    render(host());
    const calls = () => Object.values(dialogs).map(({ load }) => load.mock.calls.length);
    expect(calls()).toEqual([0, 0, 0]);
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    vi.advanceTimersByTime(2000);
    expect(calls()).toEqual([0, 0, 0]);
    cleanup();
    online.mockReturnValue(true);
    render(host());
    vi.advanceTimersByTime(2000);
    expect(calls()).toEqual([1, 1, 1]);
  } finally {
    vi.useRealTimers();
  }
});

// F-204s12-1: a hidden workspace loses the focus, and the dialog has no place to give it back to.
// A lazy component is loaded once per page, so each dialog has one test that sees it loading.
it.each(["palette", "versions", "goals"] as const)(
  "leaves the workspace in place while the dialog %s loads, and takes the focus out of the text",
  async (overlay) => {
    const { name, arrive } = dialogs[overlay];
    const onCloseOverlay = vi.fn();
    const view = render(host());
    const text = screen.getByLabelText("Text");
    text.focus();
    view.rerender(host({ overlay, onCloseOverlay }));
    // F-204s15-1: at once, the next letter is not for the text.
    const waiting = screen.getByRole("dialog", { name: "Lade …" });
    expect(waiting).toHaveFocus();
    expect(fireEvent.keyDown(waiting, { key: "Tab" })).toBe(false);
    expect(onCloseOverlay).not.toHaveBeenCalled();
    const below = vi.fn();
    document.addEventListener("keydown", below);
    fireEvent.keyDown(waiting, { key: "Escape" });
    document.removeEventListener("keydown", below);
    expect(onCloseOverlay).toHaveBeenCalledOnce();
    // A sheet under it hears Escape at the document.
    expect(below).not.toHaveBeenCalled();
    view.rerender(host());
    expect(text).toHaveFocus();
    expect(onCloseOverlay).toHaveBeenCalledOnce();
    // F-204s17-1: a click into the text while it waits, and the author has gone on.
    view.rerender(host({ overlay, onCloseOverlay }));
    fireEvent.blur(screen.getByRole("dialog", { name: "Lade …" }));
    // Only the window lost the focus.
    expect(onCloseOverlay).toHaveBeenCalledOnce();
    act(() => text.focus());
    expect(onCloseOverlay).toHaveBeenCalledTimes(2);
    view.rerender(host());
    expect(text).toHaveFocus();
    view.rerender(host({ overlay }));
    await act(settle);
    expect(text).not.toHaveFocus();
    expect(screen.queryByText(name)).toBeNull();
    expect(screen.queryByText("Alles lädt")).toBeNull();
    expect(screen.getByText("Arbeitsbereich")).toBeVisible();
    arrive();
    expect(await screen.findByText(name)).toBeVisible();
    // Where the dialog finds it, and gives it back to.
    expect(text).toHaveFocus();
    expect(screen.getByText("Arbeitsbereich")).toBeVisible();
  },
);

it("remembers where the focus came from when its effects run twice, as in the dev server", () => {
  const onClose = vi.fn();
  const page = (waiting: boolean) => (
    <StrictMode>
      <I18nProvider>
        <textarea aria-label="Text" />
        {waiting && <OverlayWaiting onClose={onClose} />}
      </I18nProvider>
    </StrictMode>
  );
  const view = render(page(false));
  const text = screen.getByLabelText("Text");
  text.focus();
  view.rerender(page(true));
  expect(screen.getByRole("dialog", { name: "Lade …" })).toHaveFocus();
  view.rerender(page(false));
  expect(text).toHaveFocus();
  expect(onClose).not.toHaveBeenCalled();
});

describe("the assistant drawer of a world with a running job", () => {
  // First: a lazy component is loaded once per page, so only this test sees it loading.
  it("does not blank the workspace while it loads, then is mounted closed", async () => {
    let arrive: () => void = () => {};
    const loaded = drawer.load();
    drawer.load.mockReturnValue(
      new Promise((resolve) => {
        arrive = () => resolve(loaded);
      }),
    );
    stored.set("quiltor-assistant:welt", JSON.stringify(running));
    render(host());
    await settle();
    expect(drawer.load).toHaveBeenCalledTimes(2);
    expect(screen.queryByText("Alles lädt")).toBeNull();
    expect(screen.getByText("Arbeitsbereich")).toBeVisible();
    arrive();
    await vi.waitFor(() => expect(drawer.mounted).toHaveBeenCalled());
    expect(drawer.mounted.mock.calls[0][0].open).toBe(false);
  });

  it.each([
    ["no history", undefined],
    ["an answered job", [{ ...running[0], reply: { message: "Fertig." } }]],
    ["a failed job", [{ ...running[0], error: "Nein." }]],
  ])("stays unmounted with %s", async (_name, entries) => {
    if (entries) stored.set("quiltor-assistant:welt", JSON.stringify(entries));
    render(host());
    await settle();
    expect(drawer.load).not.toHaveBeenCalled();
    expect(drawer.mounted).not.toHaveBeenCalled();
  });

  it("waits until it is known whose conversations these are", async () => {
    const shared = { ...INSTANCE, multiUser: true, signOut: true };
    stored.set("quiltor-assistant.v2:ada:welt", JSON.stringify(running));
    // A key from before histories belonged to accounts: nobody's, and not a reason to mount.
    stored.set("quiltor-assistant:welt", JSON.stringify(running));
    const view = render(host({ instance: null, accountSub: null }));
    view.rerender(host({ instance: shared, accountSub: null }));
    await settle();
    expect(drawer.mounted).not.toHaveBeenCalled();
    view.rerender(host({ instance: shared, accountSub: "ada" }));
    await vi.waitFor(() => expect(drawer.mounted).toHaveBeenCalled());
    expect(drawer.mounted.mock.calls[0][0].accountSub).toBe("ada");
  });
});

describe("accepting in the assistant drawer (T-707)", () => {
  type Apply = (proposals: object[], shown: object[][]) => unknown;
  const world = {
    nodes: [{ id: "ada", x: 0, y: 0, name: "Ada", sub: "" }],
    edges: [],
  };

  it("keeps what a proposal left partly open has written, and only what was shown", async () => {
    const change = vi.fn();
    const show = vi.fn();
    render(
      host({
        assistantOpen: true,
        assistantEverOpened: true,
        figures: world,
        onAssistantFiguresChange: change,
        onShowFigures: show,
      }),
    );
    await vi.waitFor(() => expect(drawer.mounted).toHaveBeenCalled());
    const [props] = drawer.mounted.mock.lastCall as unknown as [{ onApply: Apply }];
    const patch = { label: "Archiv", sub: "Leitet das Archiv" };
    act(() => {
      props.onApply(
        [{ kind: "update_element", elementId: "ada", patch }],
        // The card showed the label alone: the description is not written, the proposal stays.
        [[{ place: "ada:label", field: "proposalLabel", after: "Archiv" }]],
      );
    });
    expect(change).toHaveBeenCalledOnce();
    // Each accept is a step of its own (F-707s3-4).
    expect(change.mock.calls[0]?.[1]).toEqual({ separateHistoryStep: true });
    expect(change.mock.calls[0]?.[0].nodes[0]).toMatchObject({ label: "Archiv", sub: "" });
    expect(show).toHaveBeenCalledOnce();
  });

  it("writes no step where accepting changes nothing (F-707s4-5)", async () => {
    drawer.load.mockReset().mockResolvedValue({
      default: (props: { onApply: Apply }) => {
        drawer.mounted(props as never);
        return null;
      },
    });
    const change = vi.fn();
    render(
      host({
        assistantOpen: true,
        assistantEverOpened: true,
        figures: { nodes: [{ id: "ada", x: 0, y: 0, name: "Ada", sub: "Mein" }], edges: [] },
        onAssistantFiguresChange: change,
      }),
    );
    await vi.waitFor(() => expect(drawer.mounted).toHaveBeenCalled());
    const [props] = drawer.mounted.mock.lastCall as unknown as [{ onApply: Apply }];
    act(() => {
      props.onApply(
        [{ kind: "update_element", elementId: "ada", patch: { sub: "Neu" } }],
        [
          [
            {
              place: "ada:sub",
              field: "proposalDescription",
              before: "Mein",
              after: "Neu",
              choose: true,
            },
          ],
        ],
      );
    });
    expect(change).not.toHaveBeenCalled();
  });
});
