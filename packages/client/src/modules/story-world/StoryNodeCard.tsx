import {
  type CSSProperties,
  createContext,
  type HTMLAttributes,
  type ReactNode,
  useContext,
} from "react";
import { type CardKind, cardKindClassName } from "../graph";
import type { SemanticZoomTier } from "./figures/relationships";

const COMPACT_CARD_HEIGHT = 68;
const COMPACT_CARD_WIDTH = 200;

export function storyNodeCompactLayoutHeight(viewportZoom: number, targetHeight: number): number {
  const safeZoom = safeViewportZoom(viewportZoom);
  return Math.max(COMPACT_CARD_HEIGHT, targetHeight / safeZoom);
}

export function storyNodeCompactLayoutWidth(viewportZoom: number, targetWidth: number): number {
  const safeZoom = safeViewportZoom(viewportZoom);
  return Math.max(COMPACT_CARD_WIDTH, targetWidth / safeZoom);
}

function safeViewportZoom(viewportZoom: number): number {
  return Number.isFinite(viewportZoom) && viewportZoom > 0 ? Math.max(viewportZoom, 0.08) : 1;
}

/**
 * The zoom-dependent sizes of a card, as CSS variables. A canvas sets them once on its
 * surface and every card inherits them; a card that sets them itself had to render again
 * on every step of the wheel, which on a large world was a commit per card (T-372).
 */
export function storyNodeZoomStyle(
  zoomTier: SemanticZoomTier,
  viewportZoom: number,
): CSSProperties {
  const safeZoom = safeViewportZoom(viewportZoom);
  return {
    "--semantic-scale": zoomTier === "overview" ? 1 / safeZoom : 1,
    "--node-compact-height": `${storyNodeCompactLayoutHeight(viewportZoom, 32.5)}px`,
    "--node-compact-touch-height": `${storyNodeCompactLayoutHeight(viewportZoom, 45)}px`,
    "--node-compact-width": `${storyNodeCompactLayoutWidth(viewportZoom, 98)}px`,
    "--node-compact-font-size": `${14 / safeZoom}px`,
  } as CSSProperties;
}

/**
 * The zoom tier of the canvas a card lies on, set by `StoryGraphCanvas`. A card reads it here and
 * not from its flow node: a tier in the node made every node a new one when the tier changed,
 * without the size React Flow had measured, and React Flow then took down every edge, measured
 * every card again and drew all edges anew (T-393).
 */
export const StoryNodeZoomTier = createContext<SemanticZoomTier>("detail");

export interface StoryNodeCardProps extends HTMLAttributes<HTMLDivElement> {
  /** Left out when the canvas around the card sets its tier. */
  zoomTier?: SemanticZoomTier;
  /** Left out when the canvas sets the zoom variables on its surface. */
  viewportZoom?: number;
  kind?: CardKind;
  important?: boolean;
  selected?: boolean;
  dashed?: boolean;
  modifiers?: readonly string[];
}

/** Shared visual surface and state contract for graph node renderers. */
export function StoryNodeCard({
  zoomTier: ownZoomTier,
  viewportZoom,
  kind = "person",
  important = false,
  selected = false,
  dashed = false,
  modifiers = [],
  className = "",
  style,
  ...props
}: StoryNodeCardProps) {
  const canvasZoomTier = useContext(StoryNodeZoomTier);
  const zoomTier = ownZoomTier ?? canvasZoomTier;
  const lodStyle = viewportZoom === undefined ? {} : storyNodeZoomStyle(zoomTier, viewportZoom);

  return (
    <div
      {...props}
      style={{ ...lodStyle, ...style }}
      className={[
        "story-node",
        `zoom-${zoomTier}`,
        `type-${kind}`,
        ...cardKindClassName(kind).split(" "),
        important && "is-important",
        dashed && "dashed",
        selected && "selected",
        ...modifiers,
        className,
      ]
        .filter(Boolean)
        .join(" ")}
    />
  );
}

export interface StoryNodeIdentityProps {
  kindLabel: ReactNode;
  name: string;
  leading?: ReactNode;
  trailing?: ReactNode;
  secondary?: ReactNode;
  children?: ReactNode;
}

/** Shared semantic content structure used by every draggable story node. */
export function StoryNodeIdentity({
  kindLabel,
  name,
  leading,
  trailing,
  secondary,
  children,
}: StoryNodeIdentityProps) {
  const monogram = name.trim().charAt(0).toLocaleUpperCase() || "·";

  return (
    <>
      <span className="node-kind">{kindLabel}</span>
      <span className="node-monogram" aria-hidden="true">
        {/* Its own element, so the letter is a block that can be trimmed to its ink (T-130). */}
        <span className="node-monogram-letter">{monogram}</span>
      </span>
      {/* The name is cut with an ellipsis on a narrow card; the title keeps it readable (T-124).
          It has an element of its own so that the ellipsis can sit on the name alone, while a
          symbol beside it (the star, the skull, the pin) stays whole (T-129). */}
      <strong title={name}>
        {leading}
        <span className="node-name">{name}</span>
        {trailing}
      </strong>
      {secondary && <small>{secondary}</small>}
      {children}
    </>
  );
}
