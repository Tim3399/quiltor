import { loadGardenDialog, loadSmallGarden } from "../../modules/garden";
import { preloadable } from "../overlays/preloadable";

/** The drawings load after the text of the chapter stands: nobody waits for them (T-489). */
export const SmallGarden = preloadable(loadSmallGarden);
export const GardenDialog = preloadable(loadGardenDialog);

export async function loadGarden() {
  await Promise.allSettled([SmallGarden.preload(), GardenDialog.preload()]);
  return SmallGarden.isLoaded();
}
