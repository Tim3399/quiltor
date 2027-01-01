import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import { CapabilitiesProvider, type InstanceCapabilities } from "../../shared/capabilities";
import { AssistantDrawer } from "./AssistantDrawer";
import { api, CHAPTERS, ONLINE, preferences, reply } from "./AssistantDrawer.testSupport";
import type { AssistantEntry } from "./conversationTypes";
import { forgetGpuPage, gpuOccasion, gpuSnapshot } from "./engines/webllm/gpuPage";
import type { AssistantReply } from "./model";

// The product's hosted server offers the in-browser engine alone; this browser has no WebGPU
// unless a test says so (the probe is read once per render).
const gpu = vi.hoisted(() => ({ present: false, held: null as Promise<void> | null }));
const model = vi.hoisted(() => ({
  missing: false,
  downloading: false,
  removing: false,
  listeners: new Set<() => void>(),
}));
vi.mock("./engines/registry", () => ({
  clientEngineSlots: (instance: { clientAi?: boolean } | null) =>
    instance?.clientAi === true
      ? {
          webllm: {
            executor: { execute: vi.fn() },
            wire: () => ({ kind: "webllm" }),
            Panel: () => <button type="button">Modell herunterladen</button>,
            unready: {
              subscribe: (listener: () => void) => {
                model.listeners.add(listener);
                return () => model.listeners.delete(listener);
              },
              get: () => model.missing,
            },
            downloading: {
              subscribe: (listener: () => void) => {
                model.listeners.add(listener);
                return () => model.listeners.delete(listener);
              },
              get: () => model.downloading,
            },
            removing: {
              subscribe: (listener: () => void) => {
                model.listeners.add(listener);
                return () => model.listeners.delete(listener);
              },
              get: () => model.removing,
            },
          },
        }
      : {},
}));
vi.mock("./engines/webllm/webgpu", async (original) => ({
  ...(await original<typeof import("./engines/webllm/webgpu")>()),
  currentGpuState: async () => {
    await gpu.held;
    return gpu.present ? "ready" : "missing";
  },
}));
vi.mock("./engines/webllm/gpuPage", async (original) => {
  const page = await original<typeof import("./engines/webllm/gpuPage")>();
  return { ...page, gpuOccasion: vi.fn(page.gpuOccasion) };
});
afterEach(() => {
  forgetGpuPage();
  model.missing = false;
  model.downloading = false;
  model.removing = false;
  gpu.held = null;
  vi.unstubAllGlobals();
});

const COMPOSER = "Figur anlegen, Beziehung ändern, Timeline prüfen …";
const NO_WEBGPU =
  "Die KI im Browser braucht WebGPU, und dieser Browser bietet es nicht an. Ein aktueller Browser mit WebGPU auf einem Gerät mit Grafikchip kann es.";

const HOSTED: InstanceCapabilities = {
  multiUser: true,
  assistantInstall: false,
  signOut: false,
  deviceSync: true,
  clientAi: true,
};

function renderDrawer({
  stored,
  serverAi = true,
  multiUser = true,
  webgpu = false,
  first = multiUser ? HOSTED : { ...HOSTED, multiUser: false, assistantInstall: true },
  open = true,
  entries = [],
  status = ONLINE,
}: {
  status?: typeof ONLINE;
  entries?: AssistantEntry[];
  open?: boolean;
  stored?: string;
  webgpu?: boolean;
  serverAi?: boolean;
  multiUser?: boolean;
  /** What the provider holds at first; null is "not loaded yet". */
  first?: InstanceCapabilities | null;
}) {
  gpu.present = webgpu;
  const store = new Map<string, string>();
  if (stored) store.set("quiltor-assistant-engine", stored);
  if (entries.length) store.set("quiltor-assistant:world-1", JSON.stringify(entries));
  vi.spyOn(preferences, "get").mockImplementation((key) => store.get(key) ?? null);
  vi.spyOn(preferences, "set").mockImplementation((key, value) => {
    store.set(key, value);
  });
  vi.mocked(api.status).mockResolvedValue(status as Awaited<ReturnType<typeof api.status>>);
  const tree = (value: InstanceCapabilities | null, shown = open) => (
    <I18nProvider>
      <CapabilitiesProvider value={value} user={{ serverAi }}>
        <AssistantDrawer
          worldId="world-1"
          figures={{ nodes: [], edges: [] }}
          chapters={CHAPTERS}
          currentChapterId="c1"
          open={shown}
          onApply={vi.fn()}
          onNavigate={vi.fn()}
          onBeforeSend={vi.fn().mockResolvedValue(undefined)}
          onClose={vi.fn()}
        />
      </CapabilitiesProvider>
    </I18nProvider>
  );
  const view = render(tree(first));
  return {
    store,
    arrive: (value: InstanceCapabilities) => view.rerender(tree(value)),
    show: () => view.rerender(tree(first, true)),
  };
}

describe("a stored browser choice survives a missing WebGPU (D-205, T-275 F4)", () => {
  it("stays on the browser engine, blocks sending and leaves the switch to the author", async () => {
    const { store } = renderDrawer({ stored: "webllm" });
    expect(await screen.findByText(NO_WEBGPU)).toBeInTheDocument();
    // The choice is still hers: no silent move to the server AI.
    expect(screen.getByRole("radio", { name: "Im Browser" })).toBeChecked();
    expect(screen.getByRole("radio", { name: "Server-KI" })).toBeEnabled();
    expect(screen.getByRole("radio", { name: "Server-KI" })).not.toBeChecked();
    expect(screen.getByText("Im Browser · nur Vorschläge")).toBeInTheDocument();
    expect(screen.getByPlaceholderText(COMPOSER)).toBeDisabled();
    expect(screen.getByRole("button", { name: "Welt aktualisieren" })).toBeDisabled();
    expect(store.get("quiltor-assistant-engine")).toBe("webllm");

    // Only her own click moves her to the server AI.
    fireEvent.click(screen.getByRole("radio", { name: "Server-KI" }));
    expect(store.get("quiltor-assistant-engine")).toBe("server");
    // Server AI alone is no choice any more, so the switch goes; the composer opens.
    expect(screen.getByText("Server-KI · nur Vorschläge")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByPlaceholderText(COMPOSER)).toBeEnabled());
  });

  it("keeps a question in the field while nothing can be sent (T-576-F8)", async () => {
    const { arrive } = renderDrawer({ stored: "webllm", first: { ...HOSTED, clientAi: false } });
    const field = await screen.findByPlaceholderText(COMPOSER);
    await waitFor(() => expect(field).toBeEnabled());
    fireEvent.change(field, { target: { value: "Wer ist Tarek?" } });
    arrive(HOSTED);
    expect(await screen.findByText(NO_WEBGPU)).toBeInTheDocument();
    fireEvent.keyDown(field, { key: "Enter" });
    expect(field).toHaveValue("Wer ist Tarek?");
    expect(api.chat).not.toHaveBeenCalled();

    vi.mocked(api.chat).mockResolvedValue(reply());
    fireEvent.click(screen.getByRole("radio", { name: "Server-KI" }));
    await waitFor(() => expect(field).toBeEnabled());
    fireEvent.keyDown(field, { key: "Enter" });
    await waitFor(() => expect(api.chat).toHaveBeenCalledTimes(1));
    expect(vi.mocked(api.chat).mock.calls[0][0]).toBe("Wer ist Tarek?");
  });

  it("offers no model download where the model cannot run (D-T-275-F5, F-275-2)", async () => {
    renderDrawer({ stored: "webllm" });
    expect(await screen.findByText(NO_WEBGPU)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Modell herunterladen" })).not.toBeInTheDocument();
  });

  it("keeps the earlier default for someone who never chose: the server AI", async () => {
    renderDrawer({});
    expect(await screen.findByText(NO_WEBGPU)).toBeInTheDocument();
    expect(screen.getByText("Server-KI · nur Vorschläge")).toBeInTheDocument();
    expect(screen.queryByRole("radio", { name: "Im Browser" })).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByPlaceholderText(COMPOSER)).toBeEnabled());
  });

  it("leaves a stored server choice alone", async () => {
    renderDrawer({ stored: "server" });
    expect(await screen.findByText(NO_WEBGPU)).toBeInTheDocument();
    expect(screen.getByText("Server-KI · nur Vorschläge")).toBeInTheDocument();
    expect(screen.queryByRole("radio", { name: "Im Browser" })).not.toBeInTheDocument();
  });

  it("changes nothing on a computer of one's own", async () => {
    renderDrawer({ stored: "webllm", multiUser: false });
    expect(await screen.findByText("Auf diesem Rechner · nur Vorschläge")).toBeInTheDocument();
    expect(screen.queryByText(NO_WEBGPU)).not.toBeInTheDocument();
    expect(screen.queryByRole("radiogroup", { name: "KI-Engine" })).not.toBeInTheDocument();
  });

  it("stays without the premium role too, and sends nothing (T-264-F1)", async () => {
    renderDrawer({ stored: "webllm", serverAi: false });
    expect(await screen.findByText(NO_WEBGPU)).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "Im Browser" })).toBeChecked();
    expect(screen.getByPlaceholderText(COMPOSER)).toBeDisabled();
    expect(screen.getByRole("radio", { name: "Server-KI" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
  });
});

describe("a stored browser choice survives capabilities that are not there yet (D-T-275-F5)", () => {
  it("keeps it and sends nothing while they load, then runs in the browser", async () => {
    const { store, arrive } = renderDrawer({ stored: "webllm", first: null, webgpu: true });
    await screen.findByRole("radio", { name: "Im Browser" });
    // Not loaded: the choice stays and nothing can go out, least of all to the server AI.
    expect(screen.getByRole("radio", { name: "Im Browser" })).toBeChecked();
    expect(screen.getByPlaceholderText(COMPOSER)).toBeDisabled();
    expect(screen.getByRole("button", { name: "Welt aktualisieren" })).toBeDisabled();
    expect(store.get("quiltor-assistant-engine")).toBe("webllm");
    expect(api.chat).not.toHaveBeenCalled();

    // Loaded (hosted, premium, WebGPU present): the browser engine is usable.
    arrive(HOSTED);
    await waitFor(() => expect(screen.getByPlaceholderText(COMPOSER)).toBeEnabled());
    expect(screen.getByRole("radio", { name: "Im Browser" })).toBeChecked();
    expect(screen.queryByText(NO_WEBGPU)).not.toBeInTheDocument();
    expect(api.chat).not.toHaveBeenCalled();
  });

  it("keeps it while the server has not said, so nothing is known of clientAi", async () => {
    const fallback = { multiUser: false, signOut: false, deviceSync: true };
    const { store } = renderDrawer({ stored: "webllm", first: fallback });
    await screen.findByRole("radio", { name: "Im Browser" });
    expect(screen.getByRole("radio", { name: "Im Browser" })).toBeChecked();
    expect(screen.getByPlaceholderText(COMPOSER)).toBeDisabled();
    expect(store.get("quiltor-assistant-engine")).toBe("webllm");
  });
});

describe("a failed request where the browser engine cannot run (T-585)", () => {
  it("cannot be sent again from the conversation", async () => {
    const failed = { id: "e1", question: "Wer ist Ada?", applied: [], error: "Abgebrochen." };
    renderDrawer({ stored: "webllm", entries: [failed] });
    expect(await screen.findByText(NO_WEBGPU)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Erneut versuchen" })).toBeDisabled();
    expect(api.chat).not.toHaveBeenCalled();
  });

  it("nor does anything else in a reply send (F-576s4-2)", async () => {
    const reply = {
      ok: true,
      message: "Welche Ada?",
      proposals: [],
      sources: [],
      broadScope: true,
      clarification: { candidates: [{ id: "ada", name: "Ada Quill" }] },
    } as unknown as AssistantReply;
    renderDrawer({
      stored: "webllm",
      entries: [{ id: "e1", question: "Wer ist Ada?", applied: [], reply }],
    });
    expect(await screen.findByText(NO_WEBGPU)).toBeInTheDocument();
    const senders = ["Ada Quill", "Alle Kapitel in Teilen lesen"];
    for (const name of senders) expect(screen.getByRole("button", { name })).toBeDisabled();
    fireEvent.click(screen.getByRole("radio", { name: "Server-KI" }));
    for (const name of senders)
      await waitFor(() => expect(screen.getByRole("button", { name })).toBeEnabled());
  });
});

describe("opening the assistant asks whether a missing GPU is back (T-448)", () => {
  it("asks on opening, not while it stays closed", async () => {
    vi.mocked(gpuOccasion).mockClear();
    const { show } = renderDrawer({ open: false });
    await waitFor(() => expect(gpuSnapshot()).toBe("missing"));
    expect(gpuOccasion).not.toHaveBeenCalled();
    show();
    expect(gpuOccasion).toHaveBeenCalledTimes(1);
  });
});

// T-288: without anything that could answer, only the next step is there to use.
describe("assistant without a usable model", () => {
  // Dimmed, and every control in it disabled by its fieldset; nothing is inert (D-830).
  const veiled = () =>
    [".assistant-world-update", ".assistant-messages", ".assistant-drawer footer"].map(
      (selector) => {
        const area = document.querySelector(selector);
        expect(area?.closest("[inert]")).toBeNull();
        return area?.classList.contains("material-veiled");
      },
    );
  const controls = () => [
    screen.getByRole("button", { name: "Welt aktualisieren" }),
    screen.getByRole("combobox"),
    screen.getByRole("button", { name: /^Kontext:/ }),
    screen.getByPlaceholderText(COMPOSER),
  ];
  const nextStep = () => screen.findByRole("group", { name: "Nächster Schritt" });

  it("veils the conversation while the browser model is not on this device", async () => {
    model.missing = true;
    renderDrawer({ stored: "webllm", webgpu: true });
    const note = await nextStep();
    expect(note).toContainElement(screen.getByRole("button", { name: "Modell herunterladen" }));
    // Read out from a line of its own, not from the note with its counts (F-N23s6-8).
    expect(note.closest("[aria-live]")).toBeNull();
    expect(document.querySelector("p.sr-only[aria-live=polite]")).toHaveTextContent(
      "Nächster Schritt",
    );
    expect(veiled()).toEqual([true, true, true]);
    for (const control of controls()) expect(control).toBeDisabled();
    expect(screen.getByRole("button", { name: "Modell herunterladen" })).toBeEnabled();
  });

  it("veils it while the server has no local model", async () => {
    renderDrawer({
      multiUser: false,
      status: { ...ONLINE, available: false, installed: false, reason: "Kein Modell." },
    });
    const note = await nextStep();
    expect(note).toHaveTextContent("Kein Modell.");
    expect(veiled()).toEqual([true, true, true]);
  });

  const changeModel = (missing: boolean) =>
    act(() => {
      model.missing = missing;
      for (const listener of model.listeners) listener();
    });
  const PREMIUM =
    "Der KI-Assistent auf diesem Server steht nur mit Premium-Berechtigung zur Verfügung.";

  it("veils nothing where no step leads to a model, and says why (D-818)", async () => {
    renderDrawer({ serverAi: false });
    expect(await screen.findByText(NO_WEBGPU)).toBeInTheDocument();
    expect(veiled()).toEqual([false, false, false]);
    expect(screen.queryByRole("group", { name: "Nächster Schritt" })).toBeNull();
    expect(screen.getByRole("button", { name: "Welt aktualisieren" })).toBeDisabled();
  });

  it("says the reason in the panel where the switch alone would hide it (F-N23s1-4)", async () => {
    renderDrawer({ serverAi: false, first: { ...HOSTED, clientAi: false } });
    expect(await screen.findByText(PREMIUM, { selector: "p" })).toBeInTheDocument();
    expect(veiled()).toEqual([false, false, false]);
  });

  it("veils nothing where only the operator can install the server's model (D-818)", async () => {
    renderDrawer({
      first: { ...HOSTED, clientAi: false },
      status: { ...ONLINE, available: false, installed: false, reason: "Kein Modell." },
    });
    expect(await screen.findByText("Kein Modell.")).toBeInTheDocument();
    expect(veiled()).toEqual([false, false, false]);
  });

  it("says that the browser is still being checked while the field is locked", async () => {
    renderDrawer({ serverAi: false, webgpu: true });
    const note = "Es wird noch geprüft, ob dieser Browser die KI ausführen kann.";
    expect(screen.getByText(note)).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText(note)).toBeNull());
  });

  it("names no next step while the model is only being fetched", async () => {
    model.missing = true;
    model.downloading = true;
    renderDrawer({ stored: "webllm", webgpu: true });
    expect(
      await screen.findByRole("group", { name: "Modell wird vorbereitet" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Nächster Schritt" })).toBeNull();
  });

  it("leaves a removal to its panel, and notes the step when it is over (F-676s5-3)", async () => {
    renderDrawer({ stored: "webllm", webgpu: true });
    const composer = await screen.findByPlaceholderText(COMPOSER);
    await vi.waitFor(() => expect(composer).toBeEnabled());
    composer.focus();
    model.removing = true;
    changeModel(true);
    await act(() => new Promise((done) => setTimeout(done, 20)));
    expect(veiled()).toEqual([true, true, true]);
    const said = () => document.querySelector("p.sr-only[aria-live=polite]");
    expect(said()).toHaveTextContent(/^$/);
    expect(screen.queryByRole("group", { name: "Nächster Schritt" })).toBeNull();
    expect(document.querySelector(".assistant-status")).not.toHaveFocus();
    // The button that had the focus is gone by the end of the removal.
    (document.activeElement as HTMLElement | null)?.blur();
    model.removing = false;
    changeModel(true);
    const note = await nextStep();
    expect(said()).toHaveTextContent("Nächster Schritt");
    await vi.waitFor(() => expect(note).toHaveFocus());
  });

  it("keeps the focus at the panel when the removal failed and all opens again (F-676s6-1)", async () => {
    renderDrawer({ stored: "webllm", webgpu: true });
    const composer = await screen.findByPlaceholderText(COMPOSER);
    await vi.waitFor(() => expect(composer).toBeEnabled());
    // Stands for the button that began the removal, and goes with it.
    screen.getByRole("button", { name: "Modell herunterladen" }).focus();
    model.removing = true;
    changeModel(true);
    (document.activeElement as HTMLElement | null)?.blur();
    model.removing = false;
    changeModel(false);
    await vi.waitFor(() => expect(document.querySelector(".assistant-status")).toHaveFocus());
    expect(veiled()).toEqual([false, false, false]);
    expect(screen.queryByRole("group", { name: "Nächster Schritt" })).toBeNull();
    expect(document.querySelector("p.sr-only[aria-live=polite]")).toHaveTextContent(/^$/);
  });

  it("leaves the focus where it is when the lock sets in later (F-N23s1-3)", async () => {
    renderDrawer({ stored: "webllm", webgpu: true });
    await screen.findByPlaceholderText(COMPOSER);
    const elsewhere = document.body.appendChild(document.createElement("button"));
    elsewhere.focus();
    fireEvent.keyDown(elsewhere, { key: "a" });
    changeModel(true);
    await nextStep();
    await new Promise((resolve) => requestAnimationFrame(resolve));
    expect(elsewhere).toHaveFocus();
    elsewhere.remove();
  });

  it("takes no focus where nothing had it (F-N23s6-7)", async () => {
    model.missing = false;
    renderDrawer({ stored: "webllm", webgpu: true });
    await vi.waitFor(() => expect(screen.getByPlaceholderText(COMPOSER)).toBeEnabled());
    (document.activeElement as HTMLElement | null)?.blur();
    changeModel(true);
    const note = await nextStep();
    await act(() => new Promise((done) => setTimeout(done, 20)));
    expect(note).not.toHaveFocus();
    expect(document.body).toHaveFocus();
  });

  it("keeps the note focusable when the lock goes (F-N23s6-5)", async () => {
    model.missing = true;
    renderDrawer({ stored: "webllm", webgpu: true });
    const note = await nextStep();
    note.focus();
    changeModel(false);
    await vi.waitFor(() => expect(screen.getByPlaceholderText(COMPOSER)).toBeEnabled());
    expect(note).toHaveAttribute("tabindex", "-1");
    expect(note).toHaveFocus();
  });

  it("moves no focus when the lock sets in (D-830)", async () => {
    renderDrawer({ stored: "webllm", webgpu: true });
    await screen.findByPlaceholderText(COMPOSER);
    const close = screen.getByRole("button", { name: "Assistent schließen" });
    close.focus();
    changeModel(true);
    await nextStep();
    await new Promise((resolve) => requestAnimationFrame(resolve));
    expect(close).toHaveFocus();
  });

  it("reaches the step with Tab from the note, in the compact sheet (F-N23s4-4)", async () => {
    vi.stubGlobal("matchMedia", () => ({
      matches: true,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    model.missing = true;
    renderDrawer({ stored: "webllm", webgpu: true });
    const note = await nextStep();
    note.focus();
    fireEvent.keyDown(document, { key: "Tab" });
    expect(note).toContainElement(document.activeElement as HTMLElement);
    expect(note).not.toHaveFocus();
  });

  it("gives a conversation with open proposals back unchanged once a model is there", async () => {
    const reply = {
      ok: true,
      message: "Ich schlage eine Figur vor.",
      proposals: [{ kind: "create_element", tempId: "new:igor", element: { name: "Igor" } }],
      sources: [],
      broadScope: false,
    } as unknown as AssistantReply;
    model.missing = true;
    const { store } = renderDrawer({
      stored: "webllm",
      webgpu: true,
      entries: [{ id: "e1", question: "Wer fehlt?", applied: [], reply }],
    });
    await nextStep();
    // The fieldsets that disable its controls are the lock itself, not part of the conversation.
    const conversation = () =>
      document.querySelector(".assistant-messages")?.innerHTML.replaceAll(' disabled=""', "");
    const locked = conversation();
    expect(locked).toContain("Igor");
    const saved = store.get("quiltor-assistant:world-1");

    act(() => {
      model.missing = false;
      for (const listener of model.listeners) listener();
    });
    expect(veiled()).toEqual([false, false, false]);
    expect(conversation()).toBe(locked);
    expect(store.get("quiltor-assistant:world-1")).toBe(saved);
  });

  it("leaves everything usable with a model", async () => {
    renderDrawer({ stored: "webllm", webgpu: true });
    expect(await screen.findByPlaceholderText(COMPOSER)).toBeEnabled();
    expect(screen.queryByRole("group", { name: "Nächster Schritt" })).toBeNull();
    expect(veiled()).toEqual([false, false, false]);
  });

  const conversationWithSenders = [
    { id: "failed", question: "Wer fehlt?", applied: [], error: "Keine Antwort." },
    {
      id: "asked",
      question: "Wer ist sie?",
      applied: [],
      reply: {
        ok: true,
        message: "Wen meinst du?",
        proposals: [],
        sources: [],
        broadScope: true,
        clarification: { question: "Wen?", candidates: [{ id: "ada", name: "Ada Quill" }] },
      },
    },
  ] as unknown as AssistantEntry[];

  it.each([
    ["without premium", { serverAi: false }, ONLINE],
    ["without the server's model", {}, { ...ONLINE, available: false, installed: false }],
  ])("locks what sends from a stored conversation, %s (F-N23s2-2)", async (_name, who, status) => {
    renderDrawer({
      ...who,
      status,
      first: { ...HOSTED, clientAi: false },
      entries: conversationWithSenders,
    });
    await screen.findByText("Wen meinst du?");
    for (const name of ["Erneut versuchen", "Ada Quill", "Alle Kapitel in Teilen lesen"]) {
      await waitFor(() => expect(screen.getByRole("button", { name })).toBeDisabled());
    }
    expect(veiled()).toEqual([false, false, false]);
  });

  it("says nothing of premium while the browser is being checked (F-N23s2-3)", async () => {
    let answer = () => {};
    gpu.held = new Promise((resolve) => {
      answer = resolve;
    });
    renderDrawer({ serverAi: false, webgpu: true });
    // The status is there, the GPU has not answered: the sentence needs both.
    await act(async () => {
      await vi.mocked(api.status).mock.results.at(-1)?.value;
    });
    expect(screen.queryByText(PREMIUM, { selector: "p" })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    await act(async () => answer());
  });

  it("closes an open chapter picker with the veil (F-N23s2-5)", async () => {
    renderDrawer({ stored: "webllm", webgpu: true });
    await screen.findByPlaceholderText(COMPOSER);
    const picker = screen.getByRole("button", { name: /^Kontext:/ });
    fireEvent.pointerDown(picker);
    fireEvent.click(picker);
    screen.getAllByRole("checkbox")[0]?.focus();
    changeModel(true);
    await waitFor(() => expect(screen.queryByRole("checkbox")).toBeNull());
    changeModel(false);
    expect(screen.queryByRole("checkbox")).toBeNull();
  });

  it("leaves a proposal that is being edited its focus (F-N23s2-7)", async () => {
    const reply = {
      ok: true,
      message: "Ich schlage eine Figur vor.",
      proposals: [{ kind: "create_element", tempId: "new:igor", element: { name: "Igor" } }],
      sources: [],
      broadScope: false,
    } as unknown as AssistantReply;
    renderDrawer({
      stored: "webllm",
      webgpu: true,
      entries: [{ id: "e1", question: "Wer fehlt?", applied: [], reply }],
    });
    await screen.findByPlaceholderText(COMPOSER);
    fireEvent.click(screen.getByRole("button", { name: "Bearbeiten" }));
    const editor = screen.getByRole("dialog");
    const field = within(editor).getAllByRole("textbox")[0] as HTMLElement;
    field.focus();
    changeModel(true);
    await nextStep();
    await new Promise((resolve) => requestAnimationFrame(resolve));
    expect(field).toHaveFocus();
    // Closed again, under the lock: its button is disabled, the note takes the focus (F-N23s4-3).
    fireEvent.click(within(editor).getByRole("button", { name: "Dialog schließen" }));
    await waitFor(async () => expect(await nextStep()).toHaveFocus());
  });
});
