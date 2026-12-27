import type { ReactNode } from "react";
import { Button, ProgressBar, SelectableRow } from "../../design";
import "./WritingCheck.css";

interface WritingCheckProps {
  label: string;
  busyLabel: string;
  busy: boolean;
  disabled?: boolean;
  onCheck: () => void;
  /** What the last run says, beside the button; left out while there is nothing to run. */
  result?: string;
  children: ReactNode;
}

/** The frame the grammar check and the style run share: a button, its result, the findings. */
export function WritingCheck({
  label,
  busyLabel,
  busy,
  disabled,
  onCheck,
  result,
  children,
}: WritingCheckProps) {
  return (
    <div className="grammar-tool">
      <div className="grammar-heading">
        <Button
          appearance="primary"
          onClick={onCheck}
          disabled={disabled}
          loading={busy}
          loadingLabel={busyLabel}
        >
          {busy ? busyLabel : label}
        </Button>
        {result !== undefined && (
          <span className="grammar-status muted" role="status">
            {result}
          </span>
        )}
      </div>
      {busy && <ProgressBar label={busyLabel} />}
      {children}
    </div>
  );
}

export function WritingFindings({ children }: { children: ReactNode }) {
  return <ul className="grammar-issues">{children}</ul>;
}

interface WritingFindingProps {
  text: string;
  description?: string;
  open: boolean;
  onSelect: () => void;
  children: ReactNode;
}

/** One finding: its text, and below it, when open, what is said about it. */
export function WritingFinding({
  text,
  description,
  open,
  onSelect,
  children,
}: WritingFindingProps) {
  return (
    <li>
      <SelectableRow
        className="grammar-issue-row"
        label={text}
        title={text}
        description={description}
        selected={open}
        aria-expanded={open}
        onSelect={onSelect}
      />
      {open && <div className="grammar-issue-detail">{children}</div>}
    </li>
  );
}
