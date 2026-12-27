import { useCallback, useMemo, useState } from "react";
import { useWorkspaceKeydown } from "../../../shared/hooks/useWorkspaceKeydown";
import {
  type MeasureTarget,
  measurePointsOf,
  measureSelectionOf,
  nextMeasureTargets,
} from "./placeCanvasModel";

/** Whose scale is being set: a laid-out map's, or the open level's. */
export type CalibrationTarget = { kind: "map"; id: string } | { kind: "level" };

/**
 * Measuring distances, and setting a scale by measuring a stretch. Only one of the two runs at a
 * time, and Escape ends either.
 */
export function usePlaceMeasuring() {
  const [measuring, setMeasuring] = useState(false);
  const [targets, setTargets] = useState<MeasureTarget[]>([]);
  // Whose scale, and the ends picked so far. The preview follows the pointer once one end is set,
  // so the stretch is seen as it is drawn.
  const [calibration, setCalibration] = useState<{
    target: CalibrationTarget;
    ends: MeasureTarget[];
    preview?: { x: number; y: number };
    /** Started from measuring distances: applying returns there, where the legend shows
     * the scale just set. Otherwise the mode ended without a word. */
    fromMeasuring?: boolean;
  } | null>(null);
  const calibrating = calibration !== null;

  // What the canvas draws a line between: the stretch while calibrating, else the distances.
  const shownTargets = useMemo<MeasureTarget[]>(() => {
    if (!calibration) return targets;
    const { ends, preview } = calibration;
    return ends.length === 1 && preview ? [ends[0], { kind: "point", ...preview }] : ends;
  }, [calibration, targets]);

  /** Takes a place or a free point as the next end, if anything is being measured. */
  const pick = useCallback(
    (end: MeasureTarget) => {
      if (calibrating)
        setCalibration(
          (current) =>
            current && {
              ...current,
              ends: nextMeasureTargets(current.ends, end),
              preview: undefined,
            },
        );
      else if (measuring) setTargets((current) => nextMeasureTargets(current, end));
    },
    [calibrating, measuring],
  );
  const stop = () => {
    setMeasuring(false);
    setTargets([]);
  };
  const cancelCalibration = useCallback(() => setCalibration(null), []);

  useWorkspaceKeydown(
    measuring
      ? (event) => {
          if (event.key === "Escape") stop();
        }
      : null,
  );
  useWorkspaceKeydown(
    calibrating
      ? (event) => {
          if (event.key === "Escape") cancelCalibration();
        }
      : null,
  );

  return {
    measuring,
    calibration,
    calibrating,
    selection: useMemo(() => measureSelectionOf(shownTargets), [shownTargets]),
    points: useMemo(() => measurePointsOf(shownTargets), [shownTargets]),
    pick,
    stop,
    toggle: () => {
      setMeasuring((value) => !value);
      setTargets([]);
      setCalibration(null);
    },
    /** A stretch measured on one level means nothing on another. */
    leaveLevel: useCallback(() => {
      setTargets([]);
      setCalibration(null);
    }, []),
    startCalibration: (target: CalibrationTarget) => {
      stop();
      setCalibration({ target, ends: [], fromMeasuring: measuring });
    },
    restartCalibration: (start: MeasureTarget) =>
      setCalibration((current) => current && { ...current, ends: [start], preview: undefined }),
    previewCalibration: (point: { x: number; y: number }) =>
      setCalibration((current) =>
        current?.ends.length === 1 ? { ...current, preview: point } : current,
      ),
    cancelCalibration,
    /** The scale was set: back to the distances, if that is where it began. */
    finishCalibration: () => {
      if (calibration?.fromMeasuring) setMeasuring(true);
      setCalibration(null);
    },
  };
}
