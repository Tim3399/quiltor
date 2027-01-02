import { useEffect, useState } from "react";

/**
 * Whether a media query matches, kept current. A toolbar uses it to move undo and redo into its
 * overflow menu on widths where they no longer fit as icons: hiding them with CSS would leave a
 * phone without undo, since there is no keyboard shortcut there (T-104, F-104-1).
 */
export function useMediaMatch(query: string) {
  const [matches, setMatches] = useState(
    () => typeof matchMedia === "function" && matchMedia(query).matches,
  );
  useEffect(() => {
    if (typeof matchMedia !== "function") return;
    const media = matchMedia(query);
    const change = () => setMatches(media.matches);
    change();
    media.addEventListener("change", change);
    return () => media.removeEventListener("change", change);
  }, [query]);
  return matches;
}
