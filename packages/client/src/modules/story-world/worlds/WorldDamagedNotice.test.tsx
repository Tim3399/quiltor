import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { I18nProvider } from "../../../i18n";
import { WorldDamagedNotice } from "./WorldDamagedNotice";

it("offers the text only when this window holds it", () => {
  const { rerender } = render(<WorldDamagedNotice />, { wrapper: I18nProvider });
  expect(screen.getByRole("alert")).not.toHaveTextContent("Lade deinen Text");
  expect(screen.queryByRole("button")).toBeNull();
  rerender(<WorldDamagedNotice onDownload={vi.fn()} />);
  expect(screen.getByRole("alert")).toHaveTextContent("Lade deinen Text jetzt herunter.");
  expect(screen.getByRole("button", { name: "Text herunterladen" })).toBeVisible();
});
