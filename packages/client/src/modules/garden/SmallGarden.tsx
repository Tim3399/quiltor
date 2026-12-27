import { useId } from "react";
import { Button } from "../../design";
import { useI18n } from "../../i18n";
import { GardenRow, GardenSymbols } from "./GardenPlants";
import { gardenPlants } from "./gardenPicture";
import { type GardenState, useGardenText } from "./gardenText";

/** The newest five plants and two lines; it opens the large garden. Nothing before the first
 * day that counted. */
export function SmallGarden({ onOpen, ...garden }: GardenState & { onOpen: () => void }) {
  const { t } = useI18n();
  const text = useGardenText(garden);
  const prefix = useId();
  if (garden.grown < 1) return null;
  return (
    // The frame is styled here, the button is the shared one as it is.
    <div className="garden-small">
      <Button
        appearance="ghost"
        labelOverflow="wrap"
        // The visible text, with the name of the thing in front (WCAG 2.5.3).
        aria-label={`${t("writingGarden")}: ${text.grown}. ${text.next}`}
        onClick={onOpen}
      >
        <span className="garden-small__body">
          <GardenSymbols prefix={prefix} />
          <GardenRow
            plants={gardenPlants(garden.grown).slice(-5)}
            prefix={prefix}
            resting={garden.resting}
          />
          <span>{text.grown}</span>
          <span className="garden-small__next">{text.next}</span>
        </span>
      </Button>
    </div>
  );
}
