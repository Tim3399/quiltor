export type { GardenState } from "./gardenText";

export const loadSmallGarden = () =>
  import("./SmallGarden").then(({ SmallGarden }) => ({ default: SmallGarden }));

export const loadGardenDialog = () =>
  import("./GardenDialog").then(({ GardenDialog }) => ({ default: GardenDialog }));

/** For `apps/design-gallery` only; loaded on demand so no part of it reaches the application. */
export const loadGardenScene = () => import("./GardenScene");
