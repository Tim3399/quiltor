import { useId } from "react";
import { useI18n } from "../../i18n";
import { GardenBed, GardenSymbols } from "./GardenPlants";
import { gardenBeds, gardenPlants } from "./gardenPicture";
import { type GardenState, useGardenText } from "./gardenText";

/** The large garden without its frame: the state in words, then the beds, newest first. */
export function GardenView(garden: GardenState) {
  const { t, locale } = useI18n();
  const text = useGardenText(garden);
  const prefix = useId();
  const plants = gardenPlants(garden.grown);
  const blossoms = plants.filter((plant) => plant.stage === "blossom").length;
  const beds = gardenBeds(garden.grown);
  // At rest before the first blossom there is none to call closed.
  const young = blossoms === 0;
  const picture = t(
    garden.resting
      ? young
        ? "gardenPictureRestingYoung"
        : plants.length === 1
          ? "gardenPictureRestingOne"
          : "gardenPictureResting"
      : plants.length > 1
        ? "gardenPicture"
        : young
          ? "gardenPictureYoung"
          : "gardenPictureFirst",
    { plants: plants.length.toLocaleString(locale), blossoms: blossoms.toLocaleString(locale) },
  );
  return (
    <div className="garden-view">
      <p>{text.state}</p>
      {garden.resting && (
        <p className="garden-view__help">
          {t(young ? "gardenRestingHelpYoung" : "gardenRestingHelp")}
        </p>
      )}
      {garden.grown > 0 && (
        <p className="garden-view__numbers">
          {text.grown}
          {/* The picture's label, for those who see it; a screen reader has it there. */}
          <span aria-hidden="true">
            {" · "}
            {picture}
          </span>
        </p>
      )}
      <GardenSymbols prefix={prefix} />
      <div
        className="garden-view__beds"
        {...(garden.grown > 0 ? { role: "img", "aria-label": picture } : { "aria-hidden": true })}
      >
        {(beds.length ? beds : [[]]).map((bed) => (
          <GardenBed
            key={bed[0]?.index ?? "empty"}
            plants={bed}
            prefix={prefix}
            resting={garden.resting}
          />
        ))}
      </div>
    </div>
  );
}
