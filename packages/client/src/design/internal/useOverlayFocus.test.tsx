import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it } from "vitest";
import { Dialog } from "../components/Dialog/Dialog";
import { Sheet } from "../components/Sheet/Sheet";

// Overlays open one after another, as in the product: each step is its own render.

function Inner({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <Dialog title={title} closeLabel={`close ${title}`} onClose={() => {}}>
      <button type="button">{`ok ${title}`}</button>
      {children}
    </Dialog>
  );
}

function hiddenState(element: Element | null) {
  if (!element) throw new Error("element missing");
  return { ariaHidden: element.getAttribute("aria-hidden"), inert: element.hasAttribute("inert") };
}

const shown = { ariaHidden: null, inert: false };
const hidden = { ariaHidden: "true", inert: true };

function nested(levels: number) {
  return (
    <Sheet open label="Outer" onClose={() => {}}>
      <p data-testid="level-1">one</p>
      <p data-testid="pre-hidden" aria-hidden="true">
        already hidden
      </p>
      {levels >= 2 && (
        <Inner title="Middle">
          <p data-testid="level-2">two</p>
          {levels >= 3 && <Inner title="Deepest" />}
        </Inner>
      )}
    </Sheet>
  );
}

describe("useOverlayFocus with nested overlays (T-492)", () => {
  it("keeps a dialog inside a sheet reachable and hides the sheet's other content", () => {
    const { rerender } = render(nested(1));
    rerender(nested(2));
    const inner = screen.getByRole("dialog", { name: "Middle" });
    expect(screen.getByRole("button", { name: "ok Middle" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "close Middle" })).toBeTruthy();
    expect(inner.contains(document.activeElement)).toBe(true);
    expect(hiddenState(inner.closest(".ui-sheet"))).toEqual(shown);
    expect(hiddenState(screen.getByTestId("level-1"))).toEqual(hidden);
  });

  it("keeps the innermost of three nested overlays reachable", () => {
    const { rerender } = render(nested(1));
    rerender(nested(2));
    rerender(nested(3));
    const deepest = screen.getByRole("dialog", { name: "Deepest" });
    expect(screen.getByRole("button", { name: "ok Deepest" })).toBeTruthy();
    expect(deepest.contains(document.activeElement)).toBe(true);
    expect(screen.queryByRole("button", { name: "ok Middle" })).toBeNull();
    expect(hiddenState(screen.getByTestId("level-1"))).toEqual(hidden);
    expect(hiddenState(screen.getByTestId("level-2"))).toEqual(hidden);
  });

  it("stops hiding at the ancestor overlay and leaves what lies beside it alone", () => {
    const view = (open: boolean) => (
      <>
        <p data-testid="beside-sheet" aria-live="polite">
          status
        </p>
        <Sheet open label="Outer" onClose={() => {}}>
          <p data-testid="in-sheet">content</p>
          {open && <Inner title="Inner" />}
        </Sheet>
      </>
    );
    const { rerender } = render(view(false));
    rerender(view(true));
    expect(hiddenState(screen.getByTestId("in-sheet"))).toEqual(hidden);
    expect(hiddenState(screen.getByTestId("beside-sheet"))).toEqual(shown);
  });

  it("still hides a sibling overlay whole", () => {
    const view = (open: boolean) => (
      <>
        <Sheet open label="Sheet" onClose={() => {}}>
          <button type="button">in sheet</button>
        </Sheet>
        {open && <Inner title="Sibling" />}
      </>
    );
    const { rerender } = render(view(false));
    rerender(view(true));
    expect(screen.getByRole("dialog", { name: "Sibling" })).toBeTruthy();
    expect(hiddenState(document.querySelector(".ui-sheet"))).toEqual(hidden);
    rerender(view(false));
    expect(hiddenState(document.querySelector(".ui-sheet"))).toEqual(shown);
  });

  it("unwinds three levels in order and restores what was there before", () => {
    const { rerender } = render(nested(1));
    rerender(nested(2));
    rerender(nested(3));
    rerender(nested(2));
    expect(screen.getByRole("button", { name: "ok Middle" })).toBeTruthy();
    expect(hiddenState(screen.getByTestId("level-2"))).toEqual(shown);
    expect(hiddenState(screen.getByTestId("level-1"))).toEqual(hidden);
    rerender(nested(1));
    expect(hiddenState(screen.getByTestId("level-1"))).toEqual(shown);
    expect(hiddenState(screen.getByTestId("pre-hidden"))).toEqual({
      ariaHidden: "true",
      inert: false,
    });
    expect(screen.getByRole("dialog", { name: "Outer" })).toBeTruthy();
  });
});

describe("useOverlayFocus closing out of order (T-495)", () => {
  const view = (first: boolean, second: boolean) => (
    <Sheet open label="Outer" onClose={() => {}}>
      <p data-testid="content">content</p>
      <p data-testid="pre-hidden" aria-hidden="true">
        already hidden
      </p>
      {first && <Inner title="First" />}
      {second && <Inner title="Second" />}
    </Sheet>
  );

  it("keeps content hidden until the last overlay closes and then restores it", () => {
    const { rerender } = render(view(false, false));
    rerender(view(true, false));
    rerender(view(true, true));
    rerender(view(false, true));
    expect(screen.getByRole("dialog", { name: "Second" })).toBeTruthy();
    expect(hiddenState(screen.getByTestId("content"))).toEqual(hidden);
    rerender(view(false, false));
    expect(hiddenState(screen.getByTestId("content"))).toEqual(shown);
    expect(hiddenState(screen.getByTestId("pre-hidden"))).toEqual({
      ariaHidden: "true",
      inert: false,
    });
  });

  it("forgets what an element carried once its last overlay is gone (F-495-1)", () => {
    const { rerender } = render(view(false, false));
    rerender(view(true, false));
    rerender(view(false, false));
    const content = screen.getByTestId("content");
    // Between two overlays the element gets a state of its own.
    content.setAttribute("aria-hidden", "true");
    rerender(view(true, false));
    rerender(view(false, false));
    expect(hiddenState(content)).toEqual({ ariaHidden: "true", inert: false });
  });
});

describe("useOverlayFocus and inert areas (F-N23s1-2)", () => {
  it("wraps from a focused group that stands after the last button (F-N23s2-6)", () => {
    render(
      <Sheet open label="Waiting" onClose={() => {}}>
        <button type="button">only step</button>
        <div data-testid="note" tabIndex={-1}>
          wait
        </div>
      </Sheet>,
    );
    const only = screen.getByRole("button", { name: "only step" });
    for (const shiftKey of [false, true]) {
      screen.getByTestId("note").focus();
      fireEvent.keyDown(document, { key: "Tab", shiftKey });
      expect(document.activeElement).toBe(only);
    }
  });

  it("wraps Tab and Shift+Tab around what can still take the focus", () => {
    render(
      <Sheet open label="Veiled" onClose={() => {}}>
        <button type="button">first step</button>
        <button type="button">last step</button>
        <div inert>
          <button type="button">behind the veil</button>
        </div>
      </Sheet>,
    );
    const first = screen.getAllByRole("button")[0];
    const last = screen.getByRole("button", { name: "last step" });
    last.focus();
    fireEvent.keyDown(document, { key: "Tab" });
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(last);
  });

  it("leaves Tab to the browser from one disclosure to the next (F-N23s4-6)", () => {
    render(
      <Sheet open label="Compare" onClose={() => {}}>
        {["one", "two", "three"].map((name) => (
          <details key={name}>
            <summary>{name}</summary>
            <button type="button">{`inside ${name}`}</button>
          </details>
        ))}
      </Sheet>,
    );
    const close = screen.getByText("one");
    for (const name of ["one", "two"]) {
      screen.getByText(name).focus();
      // Not prevented: the hook did not move the focus.
      expect(fireEvent.keyDown(document, { key: "Tab" })).toBe(true);
    }
    // The last thing that takes the focus is the third summary, not the button it hides.
    screen.getByText("three").focus();
    expect(fireEvent.keyDown(document, { key: "Tab" })).toBe(false);
    expect(document.activeElement).toBe(close);
  });

  it("goes from a focused group to the button it holds (F-N23s4-4)", () => {
    render(
      <Sheet open label="Step" onClose={() => {}}>
        <button type="button">header</button>
        <div data-testid="note" tabIndex={-1}>
          <button type="button">install</button>
        </div>
        <button type="button">after</button>
      </Sheet>,
    );
    screen.getByTestId("note").focus();
    fireEvent.keyDown(document, { key: "Tab" });
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "install" }));
    screen.getByTestId("note").focus();
    fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "header" }));
  });

  it("leaves Tab between the parts of a date to the browser, and wraps behind them", async () => {
    render(
      <Inner title="Goals">
        <input type="date" aria-label="due" />
      </Inner>,
    );
    const date = screen.getByLabelText("due");
    const stops = () => [...document.querySelectorAll<HTMLElement>("span[tabindex='0']")];
    date.focus();
    // To the next part: the focus stays in the field, and nothing is left behind.
    expect(fireEvent.keyDown(date, { key: "Tab" })).toBe(true);
    expect(stops()).toHaveLength(1);
    await waitFor(() => expect(stops()).toEqual([]));
    expect(date).toHaveFocus();
    // Out of the last part: the browser reaches the stop behind the field.
    fireEvent.keyDown(date, { key: "Tab" });
    stops()[0].focus();
    await waitFor(() => expect(screen.getByRole("button", { name: "close Goals" })).toHaveFocus());
    expect(stops()).toEqual([]);
  });

  it("goes backward out of a date at the start, and into one at the end from behind", async () => {
    render(
      <Sheet open label="Dates" onClose={() => {}}>
        <input type="date" aria-label="from" />
        <input aria-label="between" />
        <input type="date" aria-label="to" />
      </Sheet>,
    );
    const [from, to] = [screen.getByLabelText("from"), screen.getByLabelText("to")];
    from.focus();
    expect(fireEvent.keyDown(from, { key: "Tab", shiftKey: true })).toBe(true);
    const stop = from.previousElementSibling as HTMLElement;
    stop.focus();
    expect(stop).toHaveFocus();
    await waitFor(() => expect(to).toHaveFocus());
    expect(stop.isConnected).toBe(false);
  });

  it("enters a date at the end from behind, going backward", async () => {
    render(
      <Inner title="Goals">
        <input type="date" aria-label="due" />
      </Inner>,
    );
    const close = screen.getByRole("button", { name: "close Goals" });
    const date = screen.getByLabelText("due");
    close.focus();
    // The browser goes on from the stop behind the field.
    expect(fireEvent.keyDown(close, { key: "Tab", shiftKey: true })).toBe(true);
    expect(document.activeElement?.previousElementSibling?.contains(date)).toBe(true);
    await waitFor(() => expect(date).toHaveFocus());
    expect(document.querySelector("span[tabindex]")).toBeNull();
  });

  it("leaves a Tab that is handled, and editable text, alone (F-N25s2-4)", () => {
    render(
      <Sheet open label="Note" onClose={() => {}}>
        <button type="button">before</button>
        {/* As an editor is: reached by Tab without a tabindex of its own. */}
        <div data-testid="editor" contentEditable suppressContentEditableWarning>
          text
        </div>
        <input aria-label="chooses" onKeyDown={(event) => event.preventDefault()} />
      </Sheet>,
    );
    const editor = screen.getByTestId("editor");
    editor.focus();
    expect(fireEvent.keyDown(editor, { key: "Tab" })).toBe(true);
    expect(document.activeElement).toBe(editor);
    const chooses = screen.getByRole("textbox", { name: "chooses" });
    chooses.focus();
    fireEvent.keyDown(chooses, { key: "Tab" });
    expect(document.activeElement).toBe(chooses);
  });
});
