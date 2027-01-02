import { type RefObject, useEffect } from "react";
import { useLatest } from "../../shared/hooks/useLatest";

const overlayStack: symbol[] = [];
const focusableSelector =
  'button:not(:disabled),a[href],input:not(:disabled),select:not(:disabled),textarea:not(:disabled),summary,[tabindex]:not([tabindex="-1"])';

/** Whether Tab reaches it. A disclosure's summary does, though not every DOM says so. */
const inTabOrder = (element: HTMLElement) =>
  element.tabIndex >= 0 || (element.tagName === "SUMMARY" && !element.hasAttribute("tabindex"));

/** Tab goes from one part of a date or time to the next before it leaves the field. */
const hasTabStopsInside = (element: HTMLElement) =>
  element.matches('input:is([type="date"],[type="time"],[type="datetime-local"],[type="month"])');

/**
 * A stop at an end of the overlay for the Tab the browser is about to carry out. If the focus is
 * on it afterwards, it goes on to `then`.
 */
function stopForThisTab(overlay: HTMLElement, atEnd: boolean, then: HTMLElement): HTMLElement {
  const stop = document.createElement("span");
  stop.tabIndex = 0;
  if (atEnd) overlay.append(stop);
  else overlay.prepend(stop);
  setTimeout(() => {
    if (document.activeElement === stop) then.focus();
    stop.remove();
  });
  return stop;
}

/**
 * Per hidden element: how many open overlays hide it, and what it carried before the first
 * did. Counted, so that overlays may close in any order (T-495).
 */
const hiddenElements = new WeakMap<
  HTMLElement,
  { holders: number; ariaHidden: string | null; inert: boolean }
>();

function hide(element: HTMLElement) {
  const state = hiddenElements.get(element) ?? {
    holders: 0,
    ariaHidden: element.getAttribute("aria-hidden"),
    inert: element.hasAttribute("inert"),
  };
  state.holders += 1;
  hiddenElements.set(element, state);
  element.setAttribute("aria-hidden", "true");
  element.setAttribute("inert", "");
}

function unhide(element: HTMLElement) {
  const state = hiddenElements.get(element);
  if (!state) return;
  state.holders -= 1;
  if (state.holders > 0) return;
  hiddenElements.delete(element);
  if (state.ariaHidden === null) element.removeAttribute("aria-hidden");
  else element.setAttribute("aria-hidden", state.ariaHidden);
  if (!state.inert) element.removeAttribute("inert");
}

/**
 * The elements a newly opened overlay hides. An earlier overlay that does not
 * contain the new one is hidden whole. An earlier overlay that contains it --
 * a dialog rendered inside a sheet -- cannot be: inert and aria-hidden reach
 * every descendant, the new overlay included. For such an ancestor, the
 * siblings along the path down to the new overlay are hidden instead.
 */
function obscuredBy(modal: HTMLElement, earlierModals: HTMLElement[]): HTMLElement[] {
  const hidden = new Set<HTMLElement>();
  for (const earlier of earlierModals) {
    if (!earlier.contains(modal)) {
      hidden.add(earlier);
      continue;
    }
    for (let node: HTMLElement = modal; node !== earlier && node.parentElement; ) {
      const parent: HTMLElement = node.parentElement;
      for (const sibling of parent.children) {
        if (sibling !== node && sibling instanceof HTMLElement) hidden.add(sibling);
      }
      node = parent;
    }
  }
  return [...hidden];
}

/** Shared focus, Escape and restoration behavior for modal design-system overlays. */
export function useOverlayFocus(
  container: RefObject<HTMLElement | null>,
  active: boolean,
  onClose: () => void,
  returnFocusRef?: RefObject<HTMLElement | null>,
) {
  const onCloseRef = useLatest(onClose);

  useEffect(() => {
    if (!active) return;
    const id = Symbol("overlay");
    const previous = document.activeElement as HTMLElement | null;
    const returnFocus = returnFocusRef?.current ?? previous;
    overlayStack.push(id);
    const modal = container.current;
    const renderedModals = [...document.querySelectorAll<HTMLElement>('[aria-modal="true"]')];
    const modalIndex = modal ? renderedModals.indexOf(modal) : -1;
    const obscuredModals =
      modal && modalIndex >= 0 ? obscuredBy(modal, renderedModals.slice(0, modalIndex)) : [];
    for (const element of obscuredModals) hide(element);
    // Straight away, in the same task as the event that opened the overlay.
    // A frame's delay is a window in which typing still lands wherever focus
    // was -- and an overlay opened by a keyboard shortcut is opened by someone
    // whose hands are already moving. A search field that swallowed its own
    // first letters into the manuscript behind it is what that looked like.
    const claimFocus = () => {
      const target =
        container.current?.querySelector<HTMLElement>("[data-autofocus],[autofocus]") ??
        container.current;
      target?.focus();
    };
    claimFocus();
    // Once more next frame, but only if it did not land: some overlays fill
    // themselves in a beat later, and their autofocus target does not exist yet
    // above. Re-focusing unconditionally would undo a deliberate move inside.
    const frame = requestAnimationFrame(() => {
      if (container.current?.contains(document.activeElement)) return;
      claimFocus();
    });
    const key = (event: KeyboardEvent) => {
      const visibleModals = [...document.querySelectorAll<HTMLElement>('[aria-modal="true"]')];
      if (
        visibleModals.length
          ? visibleModals.at(-1) !== container.current
          : overlayStack.at(-1) !== id
      ) {
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        onCloseRef.current();
        return;
      }
      // Already handled, such as a suggestion an editor takes with Tab.
      if (event.key !== "Tab" || event.defaultPrevented || !container.current) return;
      // Neither what is inert, nor what a closed disclosure holds, nor what only a script can
      // focus takes part in the loop.
      const items = [...container.current.querySelectorAll<HTMLElement>(focusableSelector)].filter(
        (item) => inTabOrder(item) && !item.closest("[inert],details:not([open])>:not(summary)"),
      );
      if (!items.length) {
        event.preventDefault();
        container.current.focus();
        return;
      }
      const first = items[0];
      const last = items.at(-1);
      if (!last) return;
      const at = document.activeElement as HTMLElement | null;
      // Between the first and the last item Tab is the browser's own. Not from an element taken
      // out of the order on purpose, such as an item inside a menu: from there the browser would
      // skip what stands before the composite, or leave the overlay.
      const outside = at?.hasAttribute("tabindex") && at.tabIndex < 0;
      if (at && at !== container.current && container.current.contains(at) && outside) {
        event.preventDefault();
        const side = event.shiftKey
          ? Node.DOCUMENT_POSITION_PRECEDING
          : Node.DOCUMENT_POSITION_FOLLOWING;
        // Forward, what the element holds comes next. Backward, exactly that side: what holds it
        // or is held by it does not stand before it.
        const beyond = items.filter((item) => {
          const position = at.compareDocumentPosition(item);
          return event.shiftKey ? position === side : Boolean(position & side);
        });
        ((event.shiftKey ? beyond.at(-1) : beyond[0]) ?? (event.shiftKey ? last : first))?.focus();
        return;
      }
      const [edge, other] = event.shiftKey ? [first, last] : [last, first];
      if (at === edge && hasTabStopsInside(edge)) {
        // Only behind its last part does the focus reach the stop.
        stopForThisTab(container.current, !event.shiftKey, other);
        return;
      }
      if (
        event.shiftKey &&
        (document.activeElement === first || document.activeElement === container.current)
      ) {
        if (hasTabStopsInside(last)) {
          // From behind the field the browser enters its last part; a script only the first.
          stopForThisTab(container.current, true, last).focus();
          return;
        }
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", key);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("keydown", key);
      const index = overlayStack.lastIndexOf(id);
      if (index >= 0) overlayStack.splice(index, 1);
      for (const element of obscuredModals) unhide(element);
      if (returnFocus?.isConnected && !returnFocus.closest("[inert]")) returnFocus.focus();
    };
  }, [active, container, returnFocusRef]);
}
