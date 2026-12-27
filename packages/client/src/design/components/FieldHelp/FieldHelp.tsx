import { CircleHelp } from "lucide-react";
import { type ReactNode, useId, useRef, useState } from "react";
import { IconButton } from "../../primitives/IconButton";
import "./FieldHelp.css";

export interface FieldHelpProps {
  /** Accessible name of the button, which names the field it explains. */
  label: string;
  text: string;
  /** The field this help belongs to. */
  children: ReactNode;
  defaultOpen?: boolean;
}

/** A "?" beside a field for specialists. Its text opens under the field, never over it. */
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
      <div className="ui-field-help__field">{children}</div>
      <IconButton
        ref={button}
        className="ui-field-help__button"
        label={label}
        icon={<CircleHelp />}
        aria-expanded={open}
        aria-controls={textId}
        onClick={() => setOpen((current) => !current)}
      />
      <div id={textId} className="ui-field-help__text" aria-live="polite">
        {open && <p>{text}</p>}
      </div>
    </div>
  );
}
