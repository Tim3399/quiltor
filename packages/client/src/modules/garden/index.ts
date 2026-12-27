export { GardenDialog } from "./GardenDialog";
export type { GardenState } from "./gardenText";
export { SmallGarden } from "./SmallGarden";

/** For `apps/design-gallery` only; loaded on demand so no part of it reaches the application. */
export const loadGardenScene = () => import("./GardenScene");
