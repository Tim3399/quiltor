import { useEffect } from "react";
import { I18nProvider } from "../../i18n";
import { GardenDialog } from "./GardenDialog";
import { GardenView } from "./GardenView";
import type { GardenState } from "./gardenText";
import { SmallGarden } from "./SmallGarden";
import "./GardenScene.css";

/**
 * The garden for the design suite: 0, 1, 10, 100 and 400 days, awake and at rest, small in the
 * width of the chapter list and large. `apps/design-gallery` opens it with `/?scene=garden`,
 * one number of days with `&days=10`, the large garden in its dialog with `&dialog`.
 */
const DAYS = [0, 1, 3, 10, 100, 400];

const garden = (grown: number, resting: boolean): GardenState => ({
  grown,
  resting,
  wordsLeft: resting ? 100 : 60,
  minimum: 100,
  grewToday: false,
});

export default function GardenScene({ theme }: { theme: "light" | "dark" }) {
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    document.documentElement.style.colorScheme = theme;
  }, [theme]);
  const query = new URLSearchParams(window.location.search);
  const only = query.get("days");
  if (query.has("dialog"))
    return (
      <I18nProvider>
        <GardenDialog {...garden(100, false)} onClose={() => {}} onChangeMinimum={() => {}} />
      </I18nProvider>
    );
  return (
    <I18nProvider>
      <main
        className="design-story-page garden-scene"
        data-design-scene="garden"
        data-design-theme={theme}
      >
        {DAYS.filter((days) => only === null || days === Number(only)).map((days) => (
          <section key={days} data-scene-part={`days-${days}`} aria-label={`${days}`}>
            {[false, true]
              .filter((resting) => days > 0 || !resting)
              .map((resting) => (
                <div key={String(resting)} data-scene-part={resting ? "resting" : "awake"}>
                  <div style={{ maxWidth: 240 }}>
                    <SmallGarden {...garden(days, resting)} onOpen={() => {}} />
                  </div>
                  <GardenView {...garden(days, resting)} />
                </div>
              ))}
          </section>
        ))}
      </main>
    </I18nProvider>
  );
}
