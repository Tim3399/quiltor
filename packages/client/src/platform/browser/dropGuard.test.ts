import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { installDropGuard } from "./dropGuard";

installDropGuard();

afterEach(() => document.body.replaceChildren());

const PAGE = "<main id='at'>Quiltor</main>";
const FILES = ["Files"];
const LINK = ["text/uri-list", "text/plain"];
const TEXT = ["text/plain", "text/html"];

/** Drags over the element `at` and drops there; says what the page kept from the browser. */
function drag(html: string, types: string[], { handled = false, onText = false } = {}) {
  document.body.innerHTML = html;
  const at = document.getElementById("at") as HTMLElement;
  if (handled) at.addEventListener("dragover", (event) => event.preventDefault());
  return ["dragover", "drop"].map((type) => {
    const event = new Event(type, { bubbles: true, cancelable: true });
    const dataTransfer = { types, dropEffect: "copy" };
    Object.assign(event, { dataTransfer });
    (onText ? (at.firstChild as Text) : at).dispatchEvent(event);
    return { prevented: event.defaultPrevented, effect: dataTransfer.dropEffect };
  });
}

const REFUSED = [
  { prevented: true, effect: "none" },
  { prevented: true, effect: "copy" },
];
const LEFT = [
  { prevented: false, effect: "copy" },
  { prevented: false, effect: "copy" },
];
/** Taken over, so that the drop arrives, and kept from the browser if nobody handles it there. */
const TAKEN = [
  { prevented: true, effect: "copy" },
  { prevented: true, effect: "copy" },
];
const editor = (editable: string) =>
  `<div class="cm-editor"><div class="cm-content" contenteditable="${editable}">
    <p id="at">Text</p></div></div>`;
const WIDGET = `<div class="cm-editor"><div class="cm-content" contenteditable="true">
  <span id="at" contenteditable="false">Text</span></div></div>`;

describe("a file or a link dropped onto the page (T-277)", () => {
  it.each([
    ["a file on the page", PAGE, FILES],
    ["a picture of another page", PAGE, [...FILES, ...LINK]],
    ["a file on a text field", "<textarea id='at'></textarea>", FILES],
    ["a file on a file field that is off", "<input id='at' type='file' disabled>", FILES],
    ["a file on a locked chapter", editor("false"), FILES],
    ["a file on a part of an open chapter that is no text", WIDGET, FILES],
    ["a file beside the text of a chapter", "<div class='cm-editor' id='at'></div>", FILES],
    ["a link on the page", PAGE, LINK],
    ["a link on a field that is read only", "<input id='at' readonly>", LINK],
    ["a link on a field that is off", "<textarea id='at' disabled></textarea>", LINK],
    ["a link on a tick box", "<input id='at' type='checkbox'>", LINK],
    ["a link on a locked chapter", editor("false"), LINK],
  ])("is refused: %s", (_, html, types) => {
    expect(drag(html, types)).toEqual(REFUSED);
  });

  it.each([
    ["a file on a file field", "<input id='at' type='file'>", FILES],
    ["a link on a text field", "<input id='at'>", LINK],
    ["a link on a note", "<textarea id='at'></textarea>", LINK],
    ["a link in a chapter", editor("true"), LINK],
    ["text on the page", PAGE, TEXT],
  ])("is left to the browser: %s", (_, html, types) => {
    expect(drag(html, types)).toEqual(LEFT);
  });

  it("lets a file drop onto an open chapter and keeps it from the browser", () => {
    expect(drag(editor("true"), FILES)).toEqual(TAKEN);
  });

  it("counts the text itself as the field it stands in", () => {
    expect(drag(editor("true"), LINK, { onText: true })).toEqual(LEFT);
    expect(drag(editor("true"), FILES, { onText: true })).toEqual(TAKEN);
    expect(drag(PAGE, FILES, { onText: true })).toEqual(REFUSED);
  });

  it("leaves a drag alone that the app has taken", () => {
    const [over] = drag(PAGE, FILES, { handled: true });
    expect(over).toEqual({ prevented: true, effect: "copy" });
  });

  it("is installed by the page's entry before anything is shown", () => {
    const entry = readFileSync("apps/web/main.tsx", "utf8");
    expect(entry.indexOf("\ninstallDropGuard();")).toBeGreaterThan(0);
    expect(entry.indexOf("\ninstallDropGuard();")).toBeLessThan(entry.indexOf("\ncreateRoot("));
  });
});
