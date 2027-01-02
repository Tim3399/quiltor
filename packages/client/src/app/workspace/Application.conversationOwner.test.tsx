import { act, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import hostedFixture from "../../../../../contracts/fixtures/application-api/capabilities/hosted.v1.json";
import { quiltorClient } from "../../platform";
import type { LoadedWorldDocuments, WorldBinding } from "../world/useWorldSession";
import {
  renderApp,
  TypingSurface,
  type TypingSurfaceProps,
  themeStub,
  useOpenedWorld,
} from "./Application.testSupport";

// T-188: whose conversation the assistant is handed, from the server's two answers on. What it
// does with it is held in OverlayHost.test.tsx and useAssistantConversation.owner.test.tsx.

const handed = vi.hoisted(() => ({ subs: [] as (string | null | undefined)[] }));
vi.mock("../overlays/OverlayHost", () => ({
  OverlayHost: ({ accountSub }: { accountSub?: string | null }) => {
    handed.subs.push(accountSub);
    return null;
  },
}));
vi.mock("../world/useWorldSession", () => ({
  useWorldSession: (load: (documents: LoadedWorldDocuments, binding: WorldBinding) => void) => {
    useOpenedWorld(load);
    return {
      worlds: [],
      world: { id: "world-a", title: "Welt" },
      isSelected: (binding: WorldBinding) => binding.worldId === "world-a",
    };
  },
}));
vi.mock("../shell/useTheme", () => ({ useTheme: () => themeStub() }));
vi.mock("./WorkspaceSurface", () => ({
  WorkspaceSurface: (props: TypingSurfaceProps) => <TypingSurface {...props} />,
}));

afterEach(() => {
  handed.subs = [];
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("whose conversation the assistant opens (T-188)", () => {
  it.each([
    ["the account's, where there are accounts", true, "ada"],
    ["nobody's in particular, where there are none", false, undefined],
  ])("is not known until the server has said, then %s", async (_, multiUser, sub) => {
    const { capabilities, identity, metadata } = quiltorClient.application;
    let say: () => void = () => undefined;
    vi.spyOn(capabilities, "current").mockImplementation(
      () =>
        new Promise((resolve) => {
          say = () =>
            resolve({ instance: { ...hostedFixture.instance, multiUser }, user: {} } as never);
        }),
    );
    const named = vi
      .spyOn(identity, "current")
      .mockResolvedValue({ ok: true, sub: "ada", email: "ada@example.org" } as never);
    vi.spyOn(metadata, "version").mockResolvedValue({ version: "3.27.0" } as never);

    renderApp();
    await screen.findByRole("button", { name: "Anfang" });
    await waitFor(() => expect(named).toHaveBeenCalled());
    await act(async () => {});
    expect(handed.subs.length).toBeGreaterThan(0);
    // Null, never undefined: undefined would open the conversation of a server without accounts.
    expect(new Set(handed.subs)).toEqual(new Set([null]));

    await act(async () => say());
    expect(handed.subs.at(-1)).toBe(sub);
  });
});
