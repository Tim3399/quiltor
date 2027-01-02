import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import { quiltorClient } from "../../platform";
import { DraftListDialog } from "./DraftListDialog";
import { draftKeys, seedV1Draft } from "./draftTestSupport";

afterEach(() => {
  vi.restoreAllMocks();
  for (const key of draftKeys()) quiltorClient.platform.preferences.remove(key);
});

describe("the list of drafts on this device", () => {
  function download() {
    seedV1Draft({ sub: "author", worldId: "world-1" }, "figures", {}, undefined);
    render(
      <I18nProvider>
        <DraftListDialog
          holder={{ kind: "user", sub: "author" }}
          page="this-page"
          worlds={[]}
          freed={false}
          onDeleted={() => {}}
          onClose={() => {}}
        />
      </I18nProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: /^Entwurf herunterladen/ }));
  }

  it("names a desktop save failure by its code", async () => {
    vi.spyOn(quiltorClient.platform.files, "save").mockResolvedValue({
      status: "failed",
      code: "file.dialog_failed",
    });
    download();
    expect(
      await screen.findByText("Der Speichern-Dialog ließ sich nicht öffnen. Versuche es erneut."),
    ).toBeVisible();
  });

  it("keeps its own sentence for a code it has no words for", async () => {
    vi.spyOn(quiltorClient.platform.files, "save").mockResolvedValue({
      status: "failed",
      code: "file.decode_failed",
    });
    download();
    expect(await screen.findByText(/Die Ausgabe ist fehlgeschlagen/)).toBeVisible();
  });

  it("does not show the text of an error nobody worded", async () => {
    vi.spyOn(quiltorClient.platform.files, "save").mockRejectedValue(new Error("bridge is gone"));
    download();
    expect(await screen.findByText(/Die Ausgabe ist fehlgeschlagen/)).toBeVisible();
    expect(screen.queryByText(/bridge is gone/)).not.toBeInTheDocument();
  });
});
