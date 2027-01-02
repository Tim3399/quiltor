// The keys that bring the caret to the start and the end of its line. On macOS Home and End only
// scroll in a text field (D-589); there it is Cmd with an arrow.
const apple = process.platform === "darwin";
export const lineStartKey = apple ? "Meta+ArrowLeft" : "Home";
export const lineEndKey = apple ? "Meta+ArrowRight" : "End";
