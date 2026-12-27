import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import { quiltorClient } from "../../platform";
import { DraftOfferDialog } from "./DraftOfferDialog";

// T-528: an offer counts as made once it is on the screen, not when it is rendered.

let visibility: DocumentVisibilityState = "visible";

afterEach(() => {
  Reflect.deleteProperty(document, "visibilityState");
  visibility = "visible";
  vi.restoreAllMocks();
});

function offer(onSeen: () => void, expired = false) {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => visibility,
  });
  return render(
    <I18nProvider>
      <DraftOfferDialog
        family="manuscript"
        draft={{ family: "manuscript", savedAt: Date.now(), value: { chapters: [] } }}
        unreadable={false}
        expired={expired}
        items={[]}
        busy={false}
        error=""
        onAdopt={() => {}}
        onDiscard={() => {}}
        onClose={() => {}}
        onSeen={onSeen}
      />
    </I18nProvider>,
  );
}

describe("the offer of a draft", () => {
  const SENTENCE = "Dieser Entwurf ist abgelaufen. Wenn du ihn schließt, wird er gelöscht.";

  it("says that closing deletes an expired draft (T-528)", () => {
    offer(() => {}, true);
    expect(screen.getByText(SENTENCE)).toBeVisible();
  });

  it("says nothing of deleting for a draft that has not expired", () => {
    offer(() => {});
    expect(screen.queryByText(SENTENCE)).toBeNull();
  });

  it("is seen at once on a page in front", () => {
    const seen = vi.fn();
    offer(seen);
    expect(seen).toHaveBeenCalledTimes(1);
  });

  it("is seen in a background tab only once the tab comes to the front", () => {
    visibility = "hidden";
    const seen = vi.fn();
    offer(seen);
    expect(seen).not.toHaveBeenCalled();
    visibility = "visible";
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(seen).toHaveBeenCalledTimes(1);
  });
});

describe("the download of a draft that cannot be taken over", () => {
  const GENERIC = /Die Ausgabe ist fehlgeschlagen/;

  function download() {
    render(
      <I18nProvider>
        <DraftOfferDialog
          family="figures"
          draft={{ family: "figures", savedAt: Date.now(), value: {} }}
          unreadable
          items={[]}
          busy={false}
          error=""
          onAdopt={() => {}}
          onDiscard={() => {}}
          onClose={() => {}}
        />
      </I18nProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Entwurf herunterladen" }));
  }

  it("names a desktop save failure by its code", async () => {
    vi.spyOn(quiltorClient.platform.files, "save").mockResolvedValue({
      status: "failed",
      code: "file.write_failed",
    });
    download();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Die Datei konnte nicht geschrieben werden.",
    );
  });

  it("keeps its own sentence for a code it has no words for", async () => {
    vi.spyOn(quiltorClient.platform.files, "save").mockResolvedValue({
      status: "failed",
      code: "file.decode_failed",
    });
    download();
    expect(await screen.findByRole("alert")).toHaveTextContent(GENERIC);
  });

  it("does not show the text of an error nobody worded", async () => {
    vi.spyOn(quiltorClient.platform.files, "save").mockRejectedValue(new Error("bridge is gone"));
    download();
    expect(await screen.findByRole("alert")).toHaveTextContent(GENERIC);
  });
});
