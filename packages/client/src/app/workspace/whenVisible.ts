/**
 * Calls `then` once the page is on the screen: at once when it is, else when it comes to the
 * front. A page rendered in a background tab has shown nothing yet (T-528). Returns the undo.
 */
export function whenVisible(then: () => void): () => void {
  if (document.visibilityState === "visible") {
    then();
    return () => {};
  }
  const look = () => {
    if (document.visibilityState !== "visible") return;
    document.removeEventListener("visibilitychange", look);
    then();
  };
  document.addEventListener("visibilitychange", look);
  return () => document.removeEventListener("visibilitychange", look);
}
