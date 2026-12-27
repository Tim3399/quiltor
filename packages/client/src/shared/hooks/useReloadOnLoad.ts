import { useEffect, useRef } from "react";

/**
 * Runs `reload` once another state was loaded into the page: what a dialog shows is then of the
 * one before. `loads` counts those loads; the first render reads nothing.
 */
export function useReloadOnLoad(loads: number, reload: () => void) {
  const seen = useRef(loads);
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a load reads again.
  useEffect(() => {
    if (loads === seen.current) return;
    seen.current = loads;
    reload();
  }, [loads]);
}
