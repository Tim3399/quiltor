import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import {
  CapabilitiesProvider,
  type InstanceCapabilities,
  type UserCapabilities,
} from "../../shared/capabilities";
import { AssistantStatusPanel } from "./AssistantStatusPanel";

const NOT_INSTALLED = {
  available: false,
  reason: "Lokales Modell ist noch nicht installiert oder gestartet.",
  installed: false,
  chunks: 0,
};

function renderPanel(capabilities: InstanceCapabilities | null) {
  render(
    <I18nProvider>
      <CapabilitiesProvider value={capabilities}>
        <AssistantStatusPanel
          status={NOT_INSTALLED}
          installState={null}
          installProgressId="progress"
          onRetry={vi.fn()}
          onInstall={vi.fn()}
        />
      </CapabilitiesProvider>
    </I18nProvider>,
  );
}

const caps = (assistantInstall?: boolean): InstanceCapabilities => ({
  multiUser: false,
  signOut: false,
  deviceSync: true,
  assistantInstall,
});

describe("assistant install on the server's capabilities (T-102)", () => {
  it.each([
    [false, "Wird vom Betreiber eingerichtet", "Jetzt einrichten"],
    [true, "Jetzt einrichten", "Wird vom Betreiber eingerichtet"],
  ])("with assistantInstall %s shows %s", (flag, shown, hidden) => {
    renderPanel(caps(flag));
    expect(screen.getByText(shown)).toBeInTheDocument();
    expect(screen.queryByText(hidden)).not.toBeInTheDocument();
  });

  it.each([
    ["has not answered yet", null],
    ["could not say", caps(undefined)],
  ])("offers and promises nothing while the server %s (T-188)", (_name, capabilities) => {
    renderPanel(capabilities);
    expect(screen.getByText(NOT_INSTALLED.reason)).toBeInTheDocument();
    expect(screen.queryByText("Jetzt einrichten")).not.toBeInTheDocument();
    expect(screen.queryByText("Wird vom Betreiber eingerichtet")).not.toBeInTheDocument();
  });
});

describe("server AI on the session's capabilities (T-102 D)", () => {
  const PREMIUM_HINT = /Premium/;
  function panel(user: UserCapabilities, premium?: boolean) {
    return (
      <I18nProvider>
        <CapabilitiesProvider value={caps(true)} user={user}>
          <AssistantStatusPanel
            status={{ ...NOT_INSTALLED, premium }}
            installState={null}
            installProgressId="progress"
            onRetry={vi.fn()}
            onInstall={vi.fn()}
          />
        </CapabilitiesProvider>
      </I18nProvider>
    );
  }

  it("shows the hint while the role is missing and drops it once granted, and back", () => {
    const view = render(panel({ serverAi: false }, true));
    expect(screen.getByText(PREMIUM_HINT)).toBeInTheDocument();
    view.rerender(panel({ serverAi: true }, false));
    expect(screen.queryByText(PREMIUM_HINT)).not.toBeInTheDocument();
    view.rerender(panel({ serverAi: false }, true));
    expect(screen.getByText(PREMIUM_HINT)).toBeInTheDocument();
  });

  it("falls back to the status field on a server that does not say", () => {
    const view = render(panel({}, false));
    expect(screen.getByText(PREMIUM_HINT)).toBeInTheDocument();
    view.rerender(panel({}, undefined));
    expect(screen.queryByText(PREMIUM_HINT)).not.toBeInTheDocument();
  });
});
