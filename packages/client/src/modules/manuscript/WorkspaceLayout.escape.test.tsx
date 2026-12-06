import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import { WorkspaceLayout } from "./WorkspaceLayout";

afterEach(cleanup);

// The compact inspector sheet closes itself on Escape (useOverlayFocus), from a note editor in
// it too. T-462 locks the page shortcuts behind a dialog; this close is not one of them.
it("closes the compact inspector sheet with Escape from a note editor in it", () => {
  const onInspectorOpen = vi.fn();
  render(
    <I18nProvider>
      <WorkspaceLayout
        layoutRef={{ current: null }}
        viewportMode="compact"
        focus={false}
        binderOpen={false}
        inspectorOpen
        hasCurrent
        sidebarWidth={240}
        inspectorWidth={320}
        editorBalance={null}
        binder={null}
        inspector={<div data-testid="note-editor" data-note-owner="chapter:k1" />}
        editor={null}
        onBinderOpen={vi.fn()}
        onInspectorOpen={onInspectorOpen}
      />
    </I18nProvider>,
  );
  expect(screen.getByRole("dialog")).toBeInTheDocument();
  fireEvent.keyDown(screen.getByTestId("note-editor"), { key: "Escape" });
  expect(onInspectorOpen).toHaveBeenCalledWith(false);
});
