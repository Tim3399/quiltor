import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import { CapabilitiesProvider } from "../../shared/capabilities";
import { AssistantStatusPanel } from "./AssistantStatusPanel";
import type { EngineChoice } from "./engines/useEngineChoice";
import type { AssistantUsage } from "./model";

const READY = { available: true, reason: "", installed: true, chunks: 3 };
const TOMORROW = "2026-12-22T00:00:00Z";
const PERIOD_END = "2027-01-04T00:00:00Z";

function local(resetAt: string): string {
  return new Date(resetAt).toLocaleString("de", { dateStyle: "medium", timeStyle: "short" });
}

function metered(day: number, month: number): AssistantUsage {
  return {
    metered: true,
    day: { percent: day, resetAt: TOMORROW },
    month: { percent: month, resetAt: PERIOD_END },
  };
}

function renderPanel(usage: AssistantUsage | null, choice?: EngineChoice) {
  const { container } = render(
    <I18nProvider>
      <CapabilitiesProvider
        value={{ multiUser: true, signOut: true, deviceSync: false, assistantInstall: false }}
      >
        <AssistantStatusPanel
          status={READY}
          installState={null}
          installProgressId="progress"
          onRetry={vi.fn()}
          onInstall={vi.fn()}
          usage={usage}
          choice={choice}
        />
      </CapabilitiesProvider>
    </I18nProvider>,
  );
  return container;
}

describe("the server engine's usage on a hosted server (T-584)", () => {
  it("shows the day and month share in one line", () => {
    const container = renderPanel(metered(42, 4));
    expect(screen.getByText("Heute 42 % · diesen Monat 4 % genutzt")).toBeInTheDocument();
    // The number and its sign never break apart.
    expect(container.querySelector(".assistant-usage strong")?.textContent).toBe(
      "Heute 42\u00a0% · diesen Monat 4\u00a0% genutzt",
    );
    expect(screen.getByText("Dein Kontingent für die Server-KI")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByText(/schon .* genutzt/)).not.toBeInTheDocument();
  });

  it("from 80 percent of the day says so, with the local reset time", () => {
    renderPanel(metered(80, 30));
    expect(
      screen.getByText(
        `Du hast heute schon 80 % deines Kontingents für die Server-KI genutzt. Es beginnt am ${local(TOMORROW)} neu.`,
      ),
    ).toBeInTheDocument();
  });

  it("names the month when the month is the fuller one", () => {
    renderPanel(metered(50, 91));
    expect(screen.getByText(/diesen Monat schon 91 %/)).toHaveTextContent(local(PERIOD_END));
  });

  it("stays quiet below 80 percent", () => {
    renderPanel(metered(79, 79));
    expect(screen.queryByText(/schon .* genutzt/)).not.toBeInTheDocument();
  });

  it.each([
    ["unmetered", { metered: false } as AssistantUsage],
    ["not read", null],
  ])("shows nothing when %s", (_, usage) => {
    const container = renderPanel(usage);
    expect(container.querySelector(".assistant-usage")).toBeNull();
    expect(screen.queryByText(/Kontingent/)).not.toBeInTheDocument();
  });

  // The share and the notice speak of the server engine only (F-584s3-8).
  it("shows nothing while the browser engine is chosen", () => {
    const container = renderPanel(metered(100, 100), {
      available: ["server", "webllm"],
      engine: "webllm",
      slot: null,
      browserUnsupported: false,
      probing: false,
      tooLittleMemory: false,
      gpuTooLimited: false,
      blocked: false,
      unsendable: false,
      choose: vi.fn(),
      current: () => ({ engine: "webllm", slot: null, unsendable: false }),
    });
    expect(container.querySelector(".assistant-usage")).toBeNull();
    expect(container.querySelector(".assistant-usage-notice")).toBeNull();
  });
});
