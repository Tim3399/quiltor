import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import hostedFixture from "../../../../../contracts/fixtures/application-api/capabilities/hosted.v1.json";
import { I18nProvider, translateUiMessage } from "../../i18n";
import { loadAssistantDrawer } from "../../modules/assistant";
import { ApplicationGatewayError, quiltorClient } from "../../platform";
import { CapabilitiesProvider } from "../../shared/capabilities";
import { useCapabilities } from "./useCapabilities";

// The browser's model lies on this device; without one the drawer stays locked (T-288).
vi.mock("@mlc-ai/web-llm", () => ({}));
vi.mock("../../modules/assistant/engines/webllm/webllmRuntime", () => ({
  MODEL_ID: "test-model",
  createWebllmRuntime: () => ({ isCached: async () => true }),
}));

/**
 * An open assistant drawer nobody touches (D-722): no timer asks a route that refreshes the
 * session, and the polls that go on do not read "unknown" as "no".
 */

// The gateway calls of the routes the server answers with the session as it stands
// (test_passive_routes.py). Every other call refreshes a token that is due.
const PASSIVE = ["assistant.status", "assistant.usage"];
const STATUS = {
  ok: true,
  available: true,
  premium: true,
  mode: "local",
  reason: "",
  installed: true,
  chunks: 3,
};
const USAGE = {
  metered: true as const,
  day: { percent: 42, resetAt: "2026-12-22T00:00:00Z" },
  month: { percent: 4, resetAt: "2027-01-04T00:00:00Z" },
};

const server = {
  rolesKnown: true,
  capabilitiesAnswers: true,
  capabilitiesFail: false,
  asked: [] as string[],
};

// null is what the gateway makes of `state: "unknown"` (platform/http/assistant.test.ts).
const ANSWERS: Record<string, () => Promise<unknown>> = {
  "capabilities.current": async () => {
    if (server.capabilitiesFail) {
      throw new ApplicationGatewayError("boom", "unavailable", { status: 500 });
    }
    if (!server.capabilitiesAnswers) return new Promise(() => {});
    return { ...hostedFixture, user: { serverAi: true } };
  },
  "assistant.status": async () => (server.rolesKnown ? STATUS : null),
  "assistant.usage": async () => (server.rolesKnown ? USAGE : null),
  "assistant.installStatus": async () => ({
    ok: true,
    running: false,
    phase: "",
    percent: 0,
    error: "",
  }),
};

/** Notes every call of the gateway, the one way the client reaches the server. */
function recordGatewayCalls() {
  for (const [port, gateway] of Object.entries(quiltorClient.application)) {
    const methods = gateway as Record<string, (...args: unknown[]) => unknown>;
    for (const [name, method] of Object.entries(methods)) {
      vi.spyOn(methods, name).mockImplementation((...args) => {
        const call = `${port}.${name}`;
        server.asked.push(call);
        return ANSWERS[call] ? ANSWERS[call]() : method(...args);
      });
    }
  }
}

// A hardware GPU for the whole file: the page asks once and remembers the answer (gpuPage.ts).
Object.defineProperty(navigator, "gpu", {
  value: { requestAdapter: async () => ({ info: { vendor: "apple" } }) },
});

let Drawer: Awaited<ReturnType<typeof loadAssistantDrawer>>["default"];

function Page() {
  const { instance, user } = useCapabilities(true);
  return (
    <CapabilitiesProvider value={instance} user={user}>
      <Drawer
        worldId="idle-world"
        figures={{ nodes: [], edges: [] }}
        chapters={[]}
        currentChapterId=""
        open
        onApply={() => ({ appliedIndices: [], skipped: [] })}
        onNavigate={() => {}}
        onBeforeSend={async () => {}}
        onClose={() => {}}
      />
    </CapabilitiesProvider>
  );
}

async function pass(milliseconds: number) {
  await act(() => vi.advanceTimersByTimeAsync(milliseconds));
}

async function openDrawer() {
  Drawer = (await loadAssistantDrawer()).default;
  vi.useFakeTimers();
  render(
    <I18nProvider>
      <Page />
    </I18nProvider>,
  );
  await pass(1_000);
}

const unavailable = () => screen.queryByText(translateUiMessage("de", "localModelUnavailable"));

beforeEach(() => {
  Object.assign(server, {
    rolesKnown: true,
    capabilitiesAnswers: true,
    capabilitiesFail: false,
    asked: [],
  });
  Element.prototype.scrollIntoView = vi.fn();
  recordGatewayCalls();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("an open assistant drawer without focus or input", () => {
  it("asks only the passive routes for ten minutes", async () => {
    await openDrawer();
    server.asked = [];
    await pass(10 * 60_000);
    expect([...new Set(server.asked)].sort()).toEqual(PASSIVE);
  });

  it("keeps what it shows and keeps polling when status answers before capabilities", async () => {
    await openDrawer();
    expect(screen.getByText("Heute 42 % · diesen Monat 4 % genutzt")).toBeInTheDocument();

    // Back after a long pause: the polls answer first, capabilities is still on its way.
    server.rolesKnown = false;
    server.capabilitiesAnswers = false;
    server.asked = [];
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    await pass(60_000);

    expect(server.asked).toContain("capabilities.current");
    expect(unavailable()).not.toBeInTheDocument();
    expect(screen.getByText("3 Quellen indexiert")).toBeInTheDocument();
    expect(screen.getByText("Heute 42 % · diesen Monat 4 % genutzt")).toBeInTheDocument();
    expect(server.asked.filter((call) => call === "assistant.usage")).toHaveLength(4);
  });
});

describe("a stored browser engine after a failed capabilities request at start (F-584s8-1)", () => {
  const preferences = quiltorClient.platform.preferences;
  const ENGINE = "quiltor-assistant-engine";

  afterEach(() => preferences.remove(ENGINE));

  it("is usable once the window gains focus", async () => {
    preferences.set(ENGINE, "webllm");
    server.capabilitiesFail = true;
    await openDrawer();
    const composer = screen.getByRole("textbox", {
      name: translateUiMessage("de", "messageToAssistantLabel"),
    });
    expect(composer).toBeDisabled();

    server.capabilitiesFail = false;
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    await pass(1_000);
    await act(() => vi.dynamicImportSettled());
    await pass(1_000);
    expect(composer).toBeEnabled();
    expect(preferences.get(ENGINE)).toBe("webllm");
  });
});
