import { loadGardenDialog, loadSmallGarden } from "../../modules/garden";
import { preloadable } from "../overlays/preloadable";

/** The drawings load after the text of the chapter stands: nobody waits for them (T-489). */
export const SmallGarden = preloadable(loadSmallGarden);
export const GardenDialog = preloadable(loadGardenDialog);

// A second try after a failed one can bring the drawing without its styles: Vite asks for a style
// file only once. So there is none before the page starts again (F-489s6-1).
let failed = false;

export const gardenLoaded = () => !failed && SmallGarden.isLoaded();

export async function loadGarden() {
  if (failed) return false;
  const parts = await Promise.allSettled([SmallGarden.preload(), GardenDialog.preload()]);
  failed ||= parts.some(({ status }) => status === "rejected");
  return gardenLoaded();
}
