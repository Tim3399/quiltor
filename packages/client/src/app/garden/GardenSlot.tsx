import { useEffect, useState } from "react";
import type { GardenState } from "../../modules/garden";
import { loadGarden, SmallGarden } from "./gardenParts";
import "./GardenSlot.css";

/**
 * The place of the small garden below the list of chapters, from the first day that counted on.
 * It has its height before the drawing is there, so the list does not move.
 */
export function GardenSlot({
  garden,
  textReady,
  onOpen,
}: {
  garden: GardenState;
  /** The chapter stands on the page; not before does the garden ask for its files. */
  textReady: boolean;
  onOpen: () => void;
}) {
  const [loaded, setLoaded] = useState(SmallGarden.isLoaded);
  useEffect(() => {
    if (!textReady || loaded) return;
    let left = false;
    let timer = 0;
    // The task after the next frame: the text is painted by then.
    const frame = requestAnimationFrame(() => {
      timer = window.setTimeout(async () => {
        const arrived = await loadGarden();
        if (!left) setLoaded(arrived);
      });
    });
    return () => {
      left = true;
      cancelAnimationFrame(frame);
      window.clearTimeout(timer);
    };
  }, [textReady, loaded]);

  if (garden.grown < 1) return null;
  return <div className="garden-slot">{loaded && <SmallGarden {...garden} onOpen={onOpen} />}</div>;
}
