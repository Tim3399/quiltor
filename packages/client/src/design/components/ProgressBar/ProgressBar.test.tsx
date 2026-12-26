import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ProgressBar } from "./ProgressBar";

afterEach(cleanup);

describe("ProgressBar", () => {
  it("clamps determinate values and exposes the numeric range", () => {
    render(<ProgressBar label="Installation" value={120} max={100} showValue />);
    const progress = screen.getByRole("progressbar", { name: "Installation" });
    expect(progress).toHaveAttribute("aria-valuenow", "100");
    expect(progress).toHaveAttribute("aria-valuemax", "100");
    expect(screen.getByText("100%")).toBeVisible();
  });

  it("marks a determinate value as active only when asked, and never an indeterminate one", () => {
    const { rerender } = render(<ProgressBar label="Liest" value={1} max={3} />);
    const bar = () => screen.getByRole("progressbar", { name: "Liest" });
    expect(bar()).not.toHaveAttribute("data-active");
    rerender(<ProgressBar label="Liest" value={1} max={3} active />);
    expect(bar()).toHaveAttribute("data-active", "true");
    expect(bar()).toHaveAttribute("aria-valuenow", "1");
    rerender(<ProgressBar label="Liest" active />);
    expect(bar()).not.toHaveAttribute("data-active");
    expect(bar()).toHaveAttribute("data-indeterminate", "true");
  });

  it("omits numeric aria values while indeterminate", () => {
    render(<ProgressBar label="Wird verarbeitet" />);
    const progress = screen.getByRole("progressbar", { name: "Wird verarbeitet" });
    expect(progress).toHaveAttribute("data-indeterminate", "true");
    expect(progress).not.toHaveAttribute("aria-valuenow");
  });
});
