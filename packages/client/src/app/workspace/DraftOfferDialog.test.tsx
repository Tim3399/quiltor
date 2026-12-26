import { act, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import { DraftOfferDialog } from "./DraftOfferDialog";

// T-528: an offer counts as made once it is on the screen, not when it is rendered.

let visibility: DocumentVisibilityState = "visible";

afterEach(() => {
  Reflect.deleteProperty(document, "visibilityState");
  visibility = "visible";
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
