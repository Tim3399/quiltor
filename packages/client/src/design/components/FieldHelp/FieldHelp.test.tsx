import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FieldHelp } from "./FieldHelp";

afterEach(cleanup);

function renderHelp(onKeyDown = vi.fn()) {
  render(
    // biome-ignore lint/a11y/noStaticElementInteractions: stands for the panel around the field.
    <div onKeyDown={onKeyDown}>
      <FieldHelp label="Hilfe zu Feld" text="Ändert die Seite.">
        {(help) => (
          <>
            {help}
            <input aria-label="Feld" />
          </>
        )}
      </FieldHelp>
    </div>,
  );
  return { button: screen.getByRole("button", { name: "Hilfe zu Feld" }), onKeyDown };
}

describe("FieldHelp", () => {
  it("opens its text after the field and closes it with the same button", () => {
    const { button } = renderHelp();
    expect(screen.queryByText("Ändert die Seite.")).toBeNull();
    expect(button).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(button);
    const text = screen.getByText("Ändert die Seite.");
    expect(button).toHaveAttribute("aria-expanded", "true");
    expect(button.getAttribute("aria-controls")).toBe(text.parentElement?.id);
    expect(screen.getByRole("textbox").compareDocumentPosition(text)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    fireEvent.click(button);
    expect(screen.queryByText("Ändert die Seite.")).toBeNull();
  });

  it("closes on Escape from the field, keeps the key and returns to the button", () => {
    const { button, onKeyDown } = renderHelp();
    fireEvent.click(button);
    // The click leaves the focus on the button; the key comes from the field.
    screen.getByRole("textbox").focus();
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Escape" });
    expect(screen.queryByText("Ändert die Seite.")).toBeNull();
    expect(button).toHaveFocus();
    expect(onKeyDown).not.toHaveBeenCalled();
  });

  it("closes on Escape after a click that left the focus elsewhere, as in WebKit", () => {
    const { button, onKeyDown } = renderHelp();
    // fireEvent.click moves no focus, like a click on a button there.
    expect(document.body).toHaveFocus();
    fireEvent.click(button);
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    expect(screen.queryByText("Ändert die Seite.")).toBeNull();
    expect(onKeyDown).not.toHaveBeenCalled();
  });

  it("leaves Escape to the panel while nothing is open", () => {
    const { onKeyDown } = renderHelp();
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Escape" });
    expect(onKeyDown).toHaveBeenCalledOnce();
  });
});
