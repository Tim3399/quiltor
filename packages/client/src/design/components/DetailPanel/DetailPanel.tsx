import { Trash2 } from "lucide-react";
import { type ReactNode, useId } from "react";
import { Button } from "../../primitives/Button";
import "./DetailPanel.css";

export interface DetailPanelDeleteButtonProps {
  /** The full action, e.g. "Figur löschen". The product owns the wording. */
  label: string;
  onClick: () => void;
  disabled?: boolean;
  /** Why deleting is not possible right now. Shown under the button while it is disabled. */
  disabledReason?: ReactNode;
}

/**
 * The one delete button of an element's detail surface (T-258, T-260): same look, last in the
 * panel. It opens the host's confirmation; data-delete-scope marks it as the one allowed delete of the whole element.
 */
export function DetailPanelDeleteButton({
  label,
  onClick,
  disabled = false,
  disabledReason,
}: DetailPanelDeleteButtonProps) {
  const reasonId = useId();
  const showReason = disabled && Boolean(disabledReason);
  return (
    <>
      <Button
        className="detail-panel__delete"
        tone="danger"
        icon={<Trash2 />}
        disabled={disabled}
        aria-describedby={showReason ? reasonId : undefined}
        data-delete-scope="element"
        onClick={onClick}
      >
        {label}
      </Button>
      {showReason && (
        <p id={reasonId} className="detail-panel__delete-reason">
          {disabledReason}
        </p>
      )}
    </>
  );
}
