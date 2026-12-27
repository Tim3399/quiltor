import type { HTMLAttributes, ReactNode } from "react";
import { classNames } from "../../internal/classNames";
import "./SidePanel.css";

export interface SidePanelProps extends HTMLAttributes<HTMLElement> {
  label: string;
  side?: "start" | "end";
  width?: "default" | "fill";
}

export function SidePanel({
  label,
  side = "end",
  width = "default",
  className,
  children,
  ...props
}: SidePanelProps) {
  return (
    <aside
      {...props}
      className={classNames("side-panel", className)}
      data-side={side}
      data-width={width}
      aria-label={label}
    >
      {children}
    </aside>
  );
}

export function SidePanelHeader({
  title,
  actions,
  className,
  ...props
}: Omit<HTMLAttributes<HTMLDivElement>, "title"> & {
  title: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div {...props} className={classNames("side-panel__header", className)}>
      <strong>{title}</strong>
      {actions && <div className="side-panel__header-actions">{actions}</div>}
    </div>
  );
}

export function SidePanelBody({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div {...props} className={classNames("side-panel__body", className)} />;
}

export function SidePanelEmpty({
  icon,
  title,
  children,
  className,
  ...props
}: HTMLAttributes<HTMLDivElement> & { icon?: ReactNode; title: ReactNode }) {
  return (
    <div {...props} className={classNames("side-panel__empty", className)}>
      {icon && <span className="side-panel__empty-icon">{icon}</span>}
      <h2>{title}</h2>
      {children && <div>{children}</div>}
    </div>
  );
}
