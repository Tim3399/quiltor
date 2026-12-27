import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DetailPanelDeleteButton } from "./DetailPanel";

afterEach(() => cleanup());

describe("DetailPanelDeleteButton", () => {
  it("is marked as the element's delete and hands the click to its host", () => {
    const remove = vi.fn();
    render(<DetailPanelDeleteButton label="Kapitel löschen" onClick={remove} />);
    const button = screen.getByRole("button", { name: "Kapitel löschen" });
    expect(button).toHaveAttribute("data-delete-scope", "element");
    fireEvent.click(button);
    expect(remove).toHaveBeenCalledOnce();
  });

  it("keeps a blocked delete visible and says why", () => {
    render(
      <DetailPanelDeleteButton
        label="Zeitpunkt löschen"
        disabled
        disabledReason="Zwei Kapitel spielen zu diesem Zeitpunkt."
        onClick={() => undefined}
      />,
    );
    const button = screen.getByRole("button", { name: "Zeitpunkt löschen" });
    expect(button).toBeDisabled();
    expect(button).toHaveAccessibleDescription("Zwei Kapitel spielen zu diesem Zeitpunkt.");
  });
});
