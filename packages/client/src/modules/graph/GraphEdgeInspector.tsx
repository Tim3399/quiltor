import { ArrowLeftRight, Link2 } from "lucide-react";
import type { ReactNode, Ref } from "react";
import { Button, Checkbox, ScrollArea, TextField, Tooltip } from "../../design";
import type { GraphEdgeColor } from "../../shared";
import type { GraphEdgeLineStyle } from "./edgeLineStyle";
import { GraphEdgeColorSelect } from "./GraphEdgeColorSelect";
import { GraphEdgeLineStyleSelect } from "./GraphEdgeLineStyleSelect";
import "./GraphEdgeInspector.css";

export type GraphEdgeInspectorLabels = {
  title: string;
  label: string;
  labelPlaceholder: string;
  directed: string;
  reverse: string;
  conflict: string;
  lineStyle: string;
  lineStyleOptions: Record<GraphEdgeLineStyle, string>;
  color: string;
  colorOptions: Record<GraphEdgeColor, string>;
};

export type GraphEdgeInspectorProps = {
  sourceLabel: string;
  targetLabel: string;
  value: string;
  directed: boolean;
  lineStyle: GraphEdgeLineStyle;
  color: GraphEdgeColor;
  semanticControls?: ReactNode;
  labels: GraphEdgeInspectorLabels;
  labelPlaceholder?: string;
  disabled?: boolean;
  toggleConflict?: boolean;
  reverseConflict?: boolean;
  onLabelChange: (label: string) => void;
  onDirectedChange: (directed: boolean) => void;
  onLineStyleChange: (lineStyle: GraphEdgeLineStyle) => void;
  onColorChange: (color: GraphEdgeColor) => void;
  onReverse?: () => void;
  /**
   * Set where the editor stands in a list beside the board: the line of the two ends is then a
   * button that leads to the edge. It hands over itself, so that the focus can come back.
   */
  onOpen?: (entry: HTMLButtonElement) => void;
  /** What the button does: its hint, and the second half of its name. */
  openLabel?: string;
  /** Set where the editor is the edge's own panel: the panel can then take the focus. */
  panelRef?: Ref<HTMLElement>;
  /** Set where a detail panel around the editor already names the edge: no frame, no heading. */
  embedded?: boolean;
};

/**
 * Domain-neutral editor for graph edge semantics.
 *
 * Storyboard and story-world domains keep ownership of persistence, temporal
 * resolution and duplicate detection. This component owns their shared
 * interaction language and presentation only.
 */
export function GraphEdgeInspector({
  sourceLabel,
  targetLabel,
  value,
  directed,
  lineStyle,
  color,
  semanticControls,
  labels,
  labelPlaceholder = labels.labelPlaceholder,
  disabled = false,
  toggleConflict = false,
  reverseConflict = false,
  onLabelChange,
  onDirectedChange,
  onLineStyleChange,
  onColorChange,
  onReverse,
  onOpen,
  openLabel,
  panelRef,
  embedded = false,
}: GraphEdgeInspectorProps) {
  const endpoints = `${sourceLabel} ${directed ? "→" : "↔"} ${targetLabel}`;
  return (
    <ScrollArea
      as="section"
      ref={panelRef}
      tabIndex={panelRef ? -1 : undefined}
      className={`graph-edge-inspector nodrag nopan nowheel${embedded ? " graph-edge-inspector--embedded" : ""}`}
      aria-label={labels.title}
    >
      {!embedded && (
        <header className="graph-edge-inspector__heading">
          <strong>{labels.title}</strong>
          {onOpen ? (
            <Tooltip content={openLabel}>
              {(trigger) => (
                <Button
                  {...trigger}
                  // The name says it already; as a description it would be read twice.
                  aria-describedby={undefined}
                  aria-label={openLabel ? `${endpoints}, ${openLabel}` : undefined}
                  className="graph-edge-inspector__open"
                  size="compact"
                  icon={<Link2 />}
                  disabled={disabled}
                  onClick={(event) => onOpen(event.currentTarget)}
                >
                  {endpoints}
                </Button>
              )}
            </Tooltip>
          ) : (
            <span className="graph-edge-inspector__endpoints">{endpoints}</span>
          )}
        </header>
      )}
      <TextField
        fieldClassName="graph-edge-inspector__label-field"
        className="graph-edge-inspector__label-control"
        label={labels.label}
        value={value}
        placeholder={labelPlaceholder}
        disabled={disabled}
        onChange={(event) => onLabelChange(event.target.value)}
      />
      <GraphEdgeLineStyleSelect
        label={labels.lineStyle}
        value={lineStyle}
        optionLabels={labels.lineStyleOptions}
        disabled={disabled}
        onChange={onLineStyleChange}
      />
      <GraphEdgeColorSelect
        label={labels.color}
        value={color}
        optionLabels={labels.colorOptions}
        disabled={disabled}
        onChange={onColorChange}
      />
      {semanticControls}
      <Checkbox
        containerClassName="graph-edge-inspector__directed"
        label={labels.directed}
        checked={directed}
        disabled={disabled || toggleConflict}
        hint={toggleConflict ? labels.conflict : undefined}
        onChange={(event) => onDirectedChange(event.target.checked)}
      />
      {directed && onReverse && (
        <div className="graph-edge-inspector__reverse">
          <Button
            appearance="ghost"
            size="compact"
            icon={<ArrowLeftRight />}
            disabled={disabled || reverseConflict}
            onClick={onReverse}
          >
            {labels.reverse}
          </Button>
          {reverseConflict && <small>{labels.conflict}</small>}
        </div>
      )}
    </ScrollArea>
  );
}
