import { useMediaMatch } from "./useMediaMatch";

/** Whether the viewport uses the compact layout, where anchored overlays become sheets. */
export function useCompactLayout() {
  return useMediaMatch("(max-width: 719px)");
}
