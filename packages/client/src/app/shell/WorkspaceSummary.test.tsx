import { render } from "@testing-library/react";
import { expect, it } from "vitest";
import { I18nProvider } from "../../i18n";
import { WorkspaceSummary } from "./WorkspaceSummary";

/** What the status line says of an empty manuscript, one text for each entry. */
function entries(dailyTarget: number | undefined, showsToday = true) {
  const { container } = render(
    <I18nProvider>
      <WorkspaceSummary
        workspace="text"
        manuscript={null}
        figures={null}
        storyboards={null}
        dailyTarget={dailyTarget}
        wordsToday={3}
        showsToday={showsToday}
      />
    </I18nProvider>,
  );
  return [...container.querySelectorAll(".status-bar__item")].map((entry) => entry.textContent);
}

it("says the words of today first with a goal for the day, last without one", () => {
  expect(entries(50).indexOf("Heute 3 von 50 Wörtern")).toBe(0);
  expect(entries(undefined).indexOf("Heute 3 Wörter")).toBe(3);
  expect(entries(undefined, false)).toHaveLength(3);
});
