import { useEffect, useState } from "react";
import type { GardenState } from "../../modules/garden";
import { gardenLoaded, loadGarden, SmallGarden } from "./gardenParts";
import "./GardenSlot.css";

/** A server on this computer answers without any network, for example on a train. */
const onThisComputer = () => /^(localhost|127\.[\d.]+|\[::1\])$/.test(location.hostname);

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
  const [loaded, setLoaded] = useState(gardenLoaded);
  // Without its files it takes no place.
  const [missing, setMissing] = useState(false);
  useEffect(() => {
    if (!textReady || loaded) return;
    let left = false;
    let timer = 0;
    const load = async () => {
      // Not without a connection: a browser may remember a failed file (F-204s17-3).
      const arrived = (navigator.onLine || onThisComputer()) && (await loadGarden());
      if (left) return;
      setLoaded(arrived);
      setMissing(!arrived);
    };
    // The task after the next frame: the text is painted by then.
    const frame = requestAnimationFrame(() => {
      timer = window.setTimeout(load);
    });
    return () => {
      left = true;
      cancelAnimationFrame(frame);
      window.clearTimeout(timer);
    };
  }, [textReady, loaded]);

  if (garden.grown < 1 || missing) return null;
  return <div className="garden-slot">{loaded && <SmallGarden {...garden} onOpen={onOpen} />}</div>;
}
