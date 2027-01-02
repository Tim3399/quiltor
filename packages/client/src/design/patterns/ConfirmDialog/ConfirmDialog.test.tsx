import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfirmDialog } from "./ConfirmDialog";

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  vi.restoreAllMocks();
});

const labels = {
  accessible: "Element löschen – halten zum Bestätigen",
  idle: "Element löschen · halten",
  active: "Weiter halten",
};

function renderClickDialog() {
  const onConfirm = vi.fn();
  const onClose = vi.fn();
  render(
    <ConfirmDialog
      title="Element löschen?"
      description="Das Element wird entfernt."
      supportingText="Die Änderung kann rückgängig gemacht werden."
      closeLabel="Dialog schließen"
      cancelLabel="Zurück"
      confirmLabel="Element löschen"
      onConfirm={onConfirm}
      onClose={onClose}
    />,
  );
  return { onConfirm, onClose };
}

function renderHoldDialog(holdDurationMs = 100) {
  const onConfirm = vi.fn();
  const onClose = vi.fn();
  render(
    <ConfirmDialog
      confirmation="hold"
      holdDurationMs={holdDurationMs}
      holdLabels={labels}
      title="Element löschen?"
      description="Das Element wird entfernt."
      closeLabel="Dialog schließen"
      cancelLabel="Zurück"
      confirmLabel="Element löschen"
      onConfirm={onConfirm}
      onClose={onClose}
    />,
  );
  const button = screen.getByRole("button", { name: labels.accessible });
  return { button, onConfirm, onClose };
}

describe("ConfirmDialog", () => {
  it("renders entirely from caller-owned copy and completes a click confirmation", () => {
    const { onConfirm, onClose } = renderClickDialog();
    const dialog = screen.getByRole("alertdialog", { name: "Element löschen?" });
    expect(dialog).toHaveAccessibleDescription(
      "Das Element wird entfernt. Die Änderung kann rückgängig gemacht werden.",
    );

    fireEvent.click(screen.getByRole("button", { name: "Element löschen" }));
    expect(onConfirm).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("preselects the caller-labelled safe option", async () => {
    renderClickDialog();
    await waitFor(() => expect(screen.getByRole("button", { name: "Zurück" })).toHaveFocus());
  });

  it("does not treat a click as a completed hold confirmation", () => {
    const { button, onConfirm } = renderHoldDialog();

    fireEvent.click(button);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("completes a continuous pointer hold exactly once", async () => {
    vi.useFakeTimers();
    const { button, onConfirm, onClose } = renderHoldDialog();
    fireEvent.pointerDown(button, { pointerId: 1 });
    expect(button.querySelector("[data-shown]")).toHaveTextContent(labels.active);
    await vi.advanceTimersByTimeAsync(200);
    expect(onConfirm).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(200);
    expect(onConfirm).toHaveBeenCalledOnce();
  });

  it("cancels a hold that ends before the threshold", async () => {
    vi.useFakeTimers();
    const { button, onConfirm } = renderHoldDialog(200);
    fireEvent.pointerDown(button, { pointerId: 1 });
    await vi.advanceTimersByTimeAsync(80);
    fireEvent.pointerUp(button, { pointerId: 1 });
    await vi.advanceTimersByTimeAsync(200);
    expect(onConfirm).not.toHaveBeenCalled();
    expect(button.querySelector("[data-shown]")).toHaveTextContent(labels.idle);
  });

  // T-512: the captured pointer never leaves the button, so the distance ends the hold.
  it("ends a pointer hold that is pulled away, but not one that trembles at the edge", async () => {
    vi.useFakeTimers();
    const { button, onConfirm } = renderHoldDialog(200);
    button.getBoundingClientRect = () =>
      ({ left: 100, right: 200, top: 100, bottom: 140 }) as DOMRect;
    // jsdom has no PointerEvent: a MouseEvent of the same name carries the position.
    const move = (clientX: number, clientY: number) =>
      fireEvent(button, new MouseEvent("pointermove", { bubbles: true, clientX, clientY }));
    fireEvent.pointerDown(button, { pointerId: 1 });
    move(208, 92);
    await vi.advanceTimersByTimeAsync(80);
    expect(button.querySelector("[data-shown]")).toHaveTextContent(labels.active);
    move(150, 160);
    expect(button.querySelector("[data-shown]")).toHaveTextContent(labels.idle);
    // Coming back does not resume it.
    move(150, 120);
    await vi.advanceTimersByTimeAsync(400);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("never starts a destructive hold from a non-primary pointer button", async () => {
    vi.useFakeTimers();
    const { button, onConfirm } = renderHoldDialog();
    fireEvent.pointerDown(button, { button: 2, pointerId: 1 });
    await vi.advanceTimersByTimeAsync(200);
    expect(onConfirm).not.toHaveBeenCalled();
    expect(button.querySelector("[data-shown]")).toHaveTextContent(labels.idle);
  });

  it("supports a continuous keyboard hold", async () => {
    vi.useFakeTimers();
    const { button, onConfirm } = renderHoldDialog();
    fireEvent.keyDown(button, { key: "Enter" });
    await vi.advanceTimersByTimeAsync(200);
    expect(onConfirm).toHaveBeenCalledOnce();
    fireEvent.keyUp(button, { key: "Enter" });
    fireEvent.keyDown(button, { key: "Enter" });
    await vi.advanceTimersByTimeAsync(200);
    expect(onConfirm).toHaveBeenCalledOnce();
  });

  // D-CI-48133783358 b: while a key was held, the shorter label moved the button to the other
  // footer row, away from a resting mouse; the pointerleave cancelled the keyboard hold.
  it("keeps a keyboard hold when the pointer leaves the button", async () => {
    vi.useFakeTimers();
    const { button, onConfirm } = renderHoldDialog();
    fireEvent.keyDown(button, { key: " " });
    await vi.advanceTimersByTimeAsync(40);
    fireEvent.pointerLeave(button);
    fireEvent.pointerUp(button);
    await vi.advanceTimersByTimeAsync(200);
    expect(onConfirm).toHaveBeenCalledOnce();
  });

  it("keeps a pointer hold when a key is released", async () => {
    vi.useFakeTimers();
    const { button, onConfirm } = renderHoldDialog();
    fireEvent.pointerDown(button, { pointerId: 1 });
    await vi.advanceTimersByTimeAsync(40);
    fireEvent.keyDown(button, { key: " " });
    fireEvent.keyUp(button, { key: " " });
    expect(onConfirm).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(onConfirm).toHaveBeenCalledOnce();
  });
});
