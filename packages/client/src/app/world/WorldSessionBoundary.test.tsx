import { act, fireEvent, render, screen } from "@testing-library/react";
import type { ComponentProps } from "react";
import { describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import { WorldSessionBoundary } from "./WorldSessionBoundary";

const listed = {
  id: "world-a",
  title: "Welt A",
  backupUrl: "",
  updated: "2026-08-23T12:00:00.000Z",
};

function renderBoundary(props: Partial<ComponentProps<typeof WorldSessionBoundary>>) {
  return render(
    <I18nProvider>
      <WorldSessionBoundary
        worlds={[listed]}
        world={null}
        needsSignIn={false}
        authError={null}
        loadError=""
        ready={false}
        theme="system"
        onTheme={vi.fn()}
        onOpen={vi.fn()}
        onCreate={vi.fn()}
        onDelete={vi.fn()}
        trash={null}
        trashError=""
        onLoadTrash={vi.fn()}
        onRestore={vi.fn()}
        onPurge={vi.fn()}
        {...props}
      >
        <p>writing view</p>
      </WorldSessionBoundary>
    </I18nProvider>,
  );
}

describe("WorldSessionBoundary", () => {
  it("shows the opening state, not the world selection, while the world from the address is opening", () => {
    renderBoundary({ opening: true });
    expect(screen.getByText("Werkstatt wird geöffnet …")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Welt öffnen" })).toBeNull();
  });

  it("offers the way back to the selection once the opening takes long", () => {
    vi.useFakeTimers();
    try {
      const leave = vi.fn();
      renderBoundary({ opening: true, onLeaveOpening: leave });
      expect(screen.queryByRole("button", { name: "Zur Weltauswahl" })).toBeNull();
      act(() => {
        vi.advanceTimersByTime(10_000);
      });
      expect(screen.getByText("Das dauert länger als sonst.")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Zur Weltauswahl" }));
      expect(leave).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows the world selection when no world is on its way", () => {
    renderBoundary({ opening: false });
    expect(screen.getByRole("heading", { name: "Welt öffnen" })).toBeTruthy();
  });
});
