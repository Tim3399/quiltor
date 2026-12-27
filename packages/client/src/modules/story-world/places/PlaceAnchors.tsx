import { Handle, Position } from "@xyflow/react";
import type { CSSProperties } from "react";

/** Both anchors in the node's middle. */
export const centredAnchor = {
  top: "50%",
  right: "auto",
  bottom: "auto",
  left: "50%",
  transform: "translate(-50%, -50%)",
} satisfies CSSProperties;

/** Where the measurement lines of a place start and end. The surface draws them, never a hand. */
export function PlaceAnchors({
  className = "",
  style,
}: {
  className?: string;
  style?: CSSProperties;
}) {
  const shared = {
    id: "place-anchor",
    isConnectable: false,
    className: `place-coordinate-handle ${className}`.trim(),
    style,
  };
  return (
    <>
      <Handle {...shared} type="target" position={Position.Top} />
      <Handle {...shared} type="source" position={Position.Bottom} />
    </>
  );
}
