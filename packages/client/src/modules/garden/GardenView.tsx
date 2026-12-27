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
  const picture = t(
    garden.resting
      ? plants.length === 1
        ? "gardenPictureRestingOne"
        : "gardenPictureResting"
      : plants.length > 1
        ? "gardenPicture"
        : blossoms
          ? "gardenPictureFirst"
          : "gardenPictureYoung",
    { plants: plants.length.toLocaleString(locale), blossoms: blossoms.toLocaleString(locale) },
  );
  return (
    <div className="garden-view">
      <p>{text.state}</p>
      {garden.resting && <p className="garden-view__help">{t("gardenRestingHelp")}</p>}
      {garden.grown > 0 && (
        <p className="garden-view__numbers">
          {text.grown}
          {" · "}
          {/* What the picture's label says, for those who see it. */}
          {picture}
        </p>
      )}
      <GardenSymbols prefix={prefix} />
      <div className="garden-view__beds" role="img" aria-label={picture}>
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
