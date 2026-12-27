import { ArrowLeft, X } from "lucide-react";
import { forwardRef, type HTMLAttributes, type ReactNode, type RefObject, useRef } from "react";
import { useOverlayFocus } from "../../internal/useOverlayFocus";
import { IconButton } from "../../primitives/IconButton";
import "./Sheet.css";

export interface SheetProps {
  open: boolean;
  label: string;
  onClose: () => void;
  children: ReactNode;
  wide?: boolean;
  className?: string;
  returnFocusRef?: RefObject<HTMLElement | null>;
  /**
   * The workspace behind keeps its keyboard shortcuts while the sheet is open: a companion
   * panel that is modal only because it covers a compact screen (D-546). Off by default.
   */
  passesWorkspaceKeys?: boolean;
}

/** A modal side sheet which becomes a bottom sheet on compact viewports. */
export function Sheet({
  open,
  label,
  onClose,
  children,
  wide = false,
  className = "",
  returnFocusRef,
  passesWorkspaceKeys = false,
}: SheetProps) {
  const panel = useRef<HTMLElement>(null);
  useOverlayFocus(panel, open, onClose, returnFocusRef);
  if (!open) return null;
  return (
    <div
      className="ui-sheet-backdrop"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <aside
        ref={panel}
        className={`ui-sheet material-sheet ${wide ? "ui-sheet--wide" : ""} ${className}`.trim()}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        data-passes-workspace-keys={passesWorkspaceKeys || undefined}
        tabIndex={-1}
      >
        {children}
      </aside>
    </div>
  );
}

export interface SheetHeaderProps extends Omit<HTMLAttributes<HTMLElement>, "title"> {
  title: ReactNode;
  closeLabel: string;
  onClose: () => void;
  actions?: ReactNode;
  /** The sheet lies over its parent: the button goes back and stands before the heading. */
  back?: boolean;
}

/** Standard sheet chrome with a visible heading and mandatory accessible close action. */
export const SheetHeader = forwardRef<HTMLElement, SheetHeaderProps>(function SheetHeader(
  { title, closeLabel, onClose, actions, back = false, className = "", ...props },
  ref,
) {
  return (
    // biome-ignore lint/a11y/noInteractiveElementToNoninteractiveRole: a header is not interactive; inside role="dialog" it would be a page banner (T-452).
    <header
      role="presentation"
      {...props}
      ref={ref}
      className={`ui-sheet__header ${className}`.trim()}
    >
      {back && <IconButton label={closeLabel} icon={<ArrowLeft />} onClick={onClose} />}
      <h2>{title}</h2>
      <div className="ui-sheet__header-actions">
        {actions}
        {!back && <IconButton label={closeLabel} icon={<X />} onClick={onClose} />}
      </div>
    </header>
  );
});

export const SheetBody = forwardRef<HTMLDivElement, HTMLAttributes<HTMLDivElement>>(
  function SheetBody({ className = "", ...props }, ref) {
    return <div {...props} ref={ref} className={`ui-sheet__body ${className}`.trim()} />;
  },
);
