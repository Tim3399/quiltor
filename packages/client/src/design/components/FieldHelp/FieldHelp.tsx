import { CircleHelp } from "lucide-react";
import { type ReactNode, useId, useRef, useState } from "react";
import { IconButton } from "../../primitives/IconButton";
import "./FieldHelp.css";

export interface FieldHelpProps {
  /** Accessible name of the button, which names the field it explains. */
  label: string;
  text: string;
  /** The field this help belongs to. It puts the button beside its label, as its `actions`. */
  children: (button: ReactNode) => ReactNode;
  defaultOpen?: boolean;
}

/** A "?" beside the label of a field for specialists. Its text opens under it, never over it. */
export function FieldHelp({ label, text, children, defaultOpen = false }: FieldHelpProps) {
  const [open, setOpen] = useState(defaultOpen);
  const button = useRef<HTMLButtonElement>(null);
  const textId = useId();
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: the button and the field own interaction; this box only takes Escape before an owning panel does.
    <div
      className="ui-field-help"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !open || event.defaultPrevented) return;
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        button.current?.focus();
      }}
    >
      {children(
        <IconButton
          ref={button}
          label={label}
          icon={<CircleHelp />}
          aria-expanded={open}
          aria-controls={textId}
          onClick={(event) => {
            // WebKit gives a clicked button no focus, and Escape would then go past this box.
            event.currentTarget.focus();
            setOpen((current) => !current);
          }}
        />,
      )}
      <div id={textId} className="ui-field-help__text" aria-live="polite">
        {open && <p>{text}</p>}
      </div>
    </div>
  );
}
