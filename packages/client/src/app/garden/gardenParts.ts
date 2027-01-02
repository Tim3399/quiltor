import { loadGardenDialog, loadSmallGarden } from "../../modules/garden";
import { missingDialog } from "../overlays/MissingPart";
import { preloadable } from "../overlays/preloadable";

/** The drawings load after the text of the chapter stands: nobody waits for them (T-489). */
export const SmallGarden = preloadable(loadSmallGarden, () => null);
export const GardenDialog = preloadable(loadGardenDialog, missingDialog("writingGarden"));

// Nobody has asked for the drawing, so one that did not come is not tried again before the page
// starts again (F-489s6-1). The dialog can be opened and tried again all the same (T-709).
let failed = false;

export const gardenLoaded = () => !failed && SmallGarden.isLoaded();

export async function loadGarden() {
  if (failed) return false;
  const parts = await Promise.allSettled([SmallGarden.preload(), GardenDialog.preload()]);
  failed ||= parts.some(({ status }) => status === "rejected");
  return gardenLoaded();
}
