import {
  type FocusEvent,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import "./Tooltip.css";

/** The first hover waits this long (styleguide §6, "Ergänzender Tooltip"). Focus opens at once. */
export const TOOLTIP_HOVER_DELAY_MS = 300;
/** Leaves time to move the pointer from the trigger onto the tooltip without it closing. */
const CLOSE_GRACE_MS = 120;

export interface TooltipTriggerProps {
  ref: (node: HTMLElement | null) => void;
  "aria-describedby": string;
  onPointerEnter: (event: PointerEvent) => void;
  onPointerLeave: (event: PointerEvent) => void;
  onPointerDown: (event: PointerEvent) => void;
  onFocus: (event: FocusEvent) => void;
  onBlur: (event: FocusEvent) => void;
  onKeyDown: (event: KeyboardEvent) => void;
  /** Only for a toggletip: whether its hint is open, and a click that opens it. */
  "aria-expanded"?: boolean;
  onClick?: () => void;
}

export interface TooltipProps {
  /** Short supplementary help. Never the only place for required information. */
  content: ReactNode;
  /** The trigger, which spreads the given props onto one focusable element. */
  children: (props: TooltipTriggerProps) => ReactNode;
  /** The tooltip's element id, for callers that let another element refer to it as well. */
  id?: string;
  /**
   * The trigger is a button whose only job is the hint (a toggletip): a click, Enter, Space or a
   * tap opens it, the trigger says whether it is open, and Escape closes it with the focus kept.
   * Its text is in the document only while open: while closed, the caller keeps the explanation's
   * one copy and points the trigger's `aria-describedby` at it.
   */
  toggletip?: boolean;
}

/**
 * A short hint on hover, keyboard focus and touch, built on the popover surface.
 * The hint stays in the document while closed, so `aria-describedby` always resolves and screen
 * readers read it without opening it; sighted users see it only on demand.
 */
export function Tooltip({ content, children, id, toggletip = false }: TooltipProps) {
  const ownId = useId();
  const tooltipId = id ?? ownId;
  // The trigger is held in state, not a ref: the trigger props are built during render.
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState({ left: 0, top: 0 });

  // Each request replaces the one before; a pending delay is dropped with it. The timer lives in
  // an effect so that the trigger props, built during render, never touch a ref.
  const [intent, setIntent] = useState<{ open: boolean; delay: number } | null>(null);
  const schedule = useCallback((next: boolean, delay: number) => {
    if (delay > 0) {
      setIntent({ open: next, delay });
      return;
    }
    setIntent(null);
    setOpen(next);
  }, []);
  useEffect(() => {
    if (!intent) return;
    const timer = setTimeout(() => setOpen(intent.open), intent.delay);
    return () => clearTimeout(timer);
  }, [intent]);

  useLayoutEffect(() => {
    if (!open || !anchor || !panel.current) return;
    // A trigger may mark the part the hint docks to, such as a lock icon inside a segment.
    const dock = anchor.querySelector<HTMLElement>("[data-tooltip-anchor]") ?? anchor;
    const box = dock.getBoundingClientRect();
    const tip = panel.current.getBoundingClientRect();
    const gap = 6;
    const margin = 12;
    const left = Math.max(margin, Math.min(box.left, innerWidth - tip.width - margin));
    // Above the trigger first: below it there is usually content the hint should not cover.
    const above = box.top - tip.height - gap;
    const top =
      above >= margin ? above : Math.min(box.bottom + gap, innerHeight - tip.height - margin);
    setPosition({ left, top });
  }, [open, anchor]);

  useEffect(() => {
    if (!open) return;
    const outside = (event: globalThis.PointerEvent) => {
      const target = event.target as Node;
      if (!anchor?.contains(target) && !panel.current?.contains(target)) setOpen(false);
    };
    const onEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", onEscape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", onEscape);
    };
  }, [open, anchor]);

  const trigger: TooltipTriggerProps = {
    ref: setAnchor,
    "aria-describedby": tooltipId,
    onPointerEnter: (event) => {
      if (event.pointerType !== "touch") schedule(true, TOOLTIP_HOVER_DELAY_MS);
    },
    onPointerLeave: (event) => {
      if (event.pointerType !== "touch") schedule(false, CLOSE_GRACE_MS);
    },
    // A touch has no hover: a tap toggles the hint instead. A toggletip opens on its click.
    onPointerDown: (event) => {
      if (event.pointerType === "touch" && !toggletip) schedule(!open, 0);
    },
    onFocus: () => schedule(true, 0),
    onBlur: () => schedule(false, 0),
    onKeyDown: (event) => {
      if (event.key === "Escape" && open) {
        event.stopPropagation();
        schedule(false, 0);
      }
    },
    ...(toggletip ? { "aria-expanded": open, onClick: () => schedule(true, 0) } : {}),
  };

  return (
    <>
      {children(trigger)}
      {createPortal(
        <div
          ref={panel}
          id={tooltipId}
          role="tooltip"
          className="ui-tooltip"
          hidden={!open}
          style={position}
          onPointerEnter={() => schedule(true, 0)}
          onPointerLeave={() => schedule(false, CLOSE_GRACE_MS)}
        >
          {/* A toggletip's text exists only while open: its caller keeps the one permanent copy. */}
          {toggletip && !open ? null : content}
        </div>,
        document.body,
      )}
    </>
  );
}
