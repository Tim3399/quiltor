import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import { quiltorClient } from "../../platform";
import { CapabilitiesProvider, type InstanceCapabilities } from "../../shared/capabilities";
import { AssistantDrawer } from "./AssistantDrawer";
import { api, CHAPTERS, ONLINE, preferences } from "./AssistantDrawer.testSupport";
import { forgetGpuPage } from "./engines/webllm/gpuPage";

// Text goes to a provider only after the author's own step (T-264-F1). The engines are the
// product's own; the test hooks offer every provider, and no provider is ever called.
const gpu = vi.hoisted(() => ({ answer: "missing" as "missing" | "never" }));
vi.mock("./engines/webllm/webgpu", async (original) => ({
  ...(await original<typeof import("./engines/webllm/webgpu")>()),
  currentGpuState: () =>
    gpu.answer === "never" ? new Promise(() => {}) : Promise.resolve(gpu.answer),
}));

const HOSTED: InstanceCapabilities = {
  multiUser: true,
  assistantInstall: false,
  signOut: true,
  deviceSync: true,
  clientAi: true,
  testHooks: true,
};
// Made up for these tests: no provider ever gave it out.
const KEY = "sk-proj-only-made-up-for-the-test-7Q2x";
const KEY_NAME = "assistant-key-openai";
const { secrets } = quiltorClient.platform;
const callProvider = vi.spyOn(api, "callProvider");

beforeEach(() => {
  gpu.answer = "missing";
  secrets.setHolder("user:ada");
  secrets.set(KEY_NAME, KEY, { remember: false });
  vi.mocked(api.status).mockResolvedValue(ONLINE as Awaited<ReturnType<typeof api.status>>);
  vi.mocked(api.chat)
    .mockReset()
    .mockImplementation(() => new Promise(() => {}));
  callProvider.mockReset().mockImplementation(() => new Promise(() => {}));
});

afterEach(() => {
  forgetGpuPage();
  secrets.setHolder(null);
  localStorage.clear();
  sessionStorage.clear();
});

async function open(
  stored: string | null,
  { serverAi = false, instance = HOSTED as InstanceCapabilities | null } = {},
) {
  if (stored) preferences.set("quiltor-assistant-engine", stored);
  render(
    <I18nProvider>
      <CapabilitiesProvider value={instance} user={{ serverAi }}>
        <AssistantDrawer
          worldId="world-1"
          figures={{ nodes: [], edges: [] }}
          chapters={CHAPTERS}
          currentChapterId="c1"
          open
          onApply={vi.fn()}
          onNavigate={vi.fn()}
          onBeforeSend={vi.fn().mockResolvedValue(undefined)}
          onClose={vi.fn()}
        />
      </CapabilitiesProvider>
    </I18nProvider>,
  );
  await screen.findByText("3 Quellen indexiert");
  await act(async () => {});
}

async function trySending() {
  const field = screen.getByRole("textbox", { name: "Nachricht an den lokalen Assistenten" });
  fireEvent.change(field, { target: { value: "Wo wohnt Ada?" } });
  fireEvent.click(screen.getByRole("button", { name: "Nachricht senden" }));
  fireEvent.click(screen.getByRole("button", { name: "Welt aktualisieren" }));
  await act(async () => {});
}

describe("an own key answers only where the author chose it (F-264s2-1)", () => {
  it("answers once she chose it", async () => {
    await open("cloud");
    await trySending();
    await waitFor(() => expect(api.chat).toHaveBeenCalled());
  });

  it.each([
    ["her browser AI finds no WebGPU", "webllm", "missing"],
    ["the browser has not said yet whether it can", "webllm", "never"],
    ["the premium role behind her server AI is gone", "server", "missing"],
    ["she never chose an engine", null, "missing"],
  ] as const)("sends nothing when %s", async (_, stored, answer) => {
    gpu.answer = answer;
    await open(stored);
    expect(screen.getByRole("radio", { name: "Eigener Schlüssel" })).not.toBeChecked();
    await trySending();
    expect(api.chat).not.toHaveBeenCalled();
    expect(callProvider).not.toHaveBeenCalled();
    expect(preferences.get("quiltor-assistant-engine")).toBe(stored);
  });

  it("sends nothing while the capabilities are not loaded, not to the server either", async () => {
    await open("cloud", { serverAi: true, instance: null });
    await trySending();
    expect(api.chat).not.toHaveBeenCalled();
    expect(callProvider).not.toHaveBeenCalled();
  });
});

describe("the choice changed in another tab (F-264s3-1)", () => {
  // The server AI stands for the engine this tab shows: it can answer at once.
  const inAnotherTab = () => preferences.set("quiltor-assistant-engine", "cloud");
  const sent = () => JSON.stringify(vi.mocked(api.chat).mock.calls[0]);

  it("shows the new one at once, and keeps what she is writing", async () => {
    await open("server", { serverAi: true });
    const field = screen.getByRole("textbox", { name: "Nachricht an den lokalen Assistenten" });
    fireEvent.change(field, { target: { value: "Wo wohnt Ada?" } });
    act(() => {
      inAnotherTab();
      window.dispatchEvent(new StorageEvent("storage", { key: "quiltor-assistant-engine" }));
    });
    expect(screen.getByRole("radio", { name: "Eigener Schlüssel" })).toBeChecked();
    expect(field).toHaveValue("Wo wohnt Ada?");
    fireEvent.click(screen.getByRole("button", { name: "Nachricht senden" }));
    await waitFor(() => expect(api.chat).toHaveBeenCalled());
    expect(sent()).toContain('"kind":"cloud"');
  });

  it("sends with the shown one when the event was missed", async () => {
    await open("server", { serverAi: true });
    inAnotherTab();
    await trySending();
    await waitFor(() => expect(api.chat).toHaveBeenCalled());
    expect(screen.getByRole("radio", { name: "Server-KI" })).toBeChecked();
    expect(sent()).not.toContain('"kind":"cloud"');
  });

  it("still counts for the very next send when it was made here", async () => {
    await open("server", { serverAi: true });
    fireEvent.click(screen.getByRole("radio", { name: "Eigener Schlüssel" }));
    await trySending();
    await waitFor(() => expect(api.chat).toHaveBeenCalled());
    expect(sent()).toContain('"kind":"cloud"');
  });
});

describe("another account in the same browser (F-264s2-2)", () => {
  it.each([
    ["in the tab whose session expired", false],
    ["in a second tab, with a key kept on the device", true],
  ])("finds no key and reads the notice, %s", async (_, remember) => {
    secrets.set(KEY_NAME, KEY, { remember });
    secrets.setHolder("user:bela");
    await open("cloud");
    expect(screen.getByLabelText("API-Schlüssel")).toHaveValue("");
    expect(screen.getByText(/antwortet dann über OpenAI in den USA/)).toBeInTheDocument();
    await trySending();
    expect(api.chat).not.toHaveBeenCalled();
    expect(callProvider).not.toHaveBeenCalled();
  });

  it("is noticed by an open panel", async () => {
    await open("cloud");
    expect(screen.getByText("OpenAI · Schlüssel endet auf 7Q2x")).toBeInTheDocument();
    act(() => secrets.setHolder("user:bela"));
    expect(screen.queryByText(/Schlüssel endet auf/)).toBeNull();
  });
});
