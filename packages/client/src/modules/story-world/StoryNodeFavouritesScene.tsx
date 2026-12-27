import { Handle, type NodeProps, Position, ReactFlow, ReactFlowProvider } from "@xyflow/react";
import { Pin, Skull } from "lucide-react";
import { useEffect } from "react";
import type { Translate } from "../../i18n";
import { GRAPH_CONNECTION_HANDLES } from "../graph";
import type { FigureFlowNode } from "./figures/FigureNode";
import { createFigureFlowNodes } from "./figures/figureCanvasModel";
import type { FigureNode } from "./model";
import "./places/PlaceNode.css";
import { StoryNodeCard, StoryNodeIdentity } from "./StoryNodeCard";

/**
 * Overview scene for T-129: forty ordinary markers packed so tightly that they overlap, and
 * six favourites standing among them: one with a name too long for its pill, and two
 * more with a symbol (a skull, a pin) beside such a name. The favourites come FIRST in the array on purpose --
 * without a z-index they would be drawn first and every later marker would cover them, which
 * is the defect this scene exists to catch.
 *
 * The nodes are the production mapping (`createFigureFlowNodes`); only the node renderer is
 * swapped for one without the i18n provider the gallery does not have.
 */
const ZOOM = 0.25;
const WIDTH = 720;
const HEIGHT = 420;

const FAVOURITES: readonly FigureNode[] = [
  { id: "fav-libelle", name: "Libelle", type: "ort", important: true, x: 1120, y: 700 },
  { id: "fav-hafen", name: "Hafenmeisterei", type: "ort", important: true, x: 1640, y: 780 },
  { id: "fav-mole", name: "Nördliche Mole", type: "ort", important: true, x: 1120, y: 940 },
  // Wider than the 140px a pill may take, so its name has to be cut with an ellipsis.
  {
    id: "fav-lang",
    name: "Die nördliche Hafenmeisterei am äußersten Kai der Gezeitenbucht",
    type: "ort",
    important: true,
    x: 1640,
    y: 940,
  },
  // The two symbols a name can carry (FigureNode, PlaceNode), each beside a name too long for
  // the pill: the symbol has to stay whole while the name is cut.
  {
    id: "fav-tot",
    name: "Die verstorbene Kartographin Mara Venn von der Gezeitenbucht",
    type: "person",
    important: true,
    x: 1120,
    y: 1180,
  },
  {
    id: "fav-pin",
    name: "Der fixierte Leuchtturm am äußersten Ende der Nördlichen Mole",
    type: "ort",
    important: true,
    x: 1640,
    y: 1180,
  },
];

const ORDINARY: readonly FigureNode[] = Array.from({ length: 40 }, (_, index) => ({
  id: `ort-${index}`,
  name: `Ort ${index + 1}`,
  type: index % 7 === 0 ? "person" : "ort",
  // A tight lattice with a deterministic wobble: nothing random, so a screenshot is stable.
  x: 1080 + (index % 8) * 90 + ((index * 37) % 23),
  y: 560 + Math.floor(index / 8) * 100 + ((index * 53) % 29),
}));

function SceneNode({ data }: NodeProps<FigureFlowNode>) {
  const item = data.figure;
  return (
    <StoryNodeCard
      zoomTier="overview"
      viewportZoom={ZOOM}
      kind={item.type || "person"}
      important={!!item.important}
    >
      <Handle id={GRAPH_CONNECTION_HANDLES.incoming} type="target" position={Position.Left} />
      <StoryNodeIdentity
        kindLabel={item.type}
        name={item.name}
        trailing={
          item.id === "fav-tot" ? (
            <Skull />
          ) : item.id === "fav-pin" ? (
            <Pin className="place-node__pinned" />
          ) : undefined
        }
      />
      <Handle id={GRAPH_CONNECTION_HANDLES.outgoing} type="source" position={Position.Right} />
    </StoryNodeCard>
  );
}

const nodeTypes = { story: SceneNode };
/** No i18n provider here either: a card is called by its name alone. */
const t: Translate = (key, params) => String(params?.name ?? key);

export function StoryNodeFavouritesScene({ theme }: { theme: "light" | "dark" }) {
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    document.documentElement.style.colorScheme = theme;
  }, [theme]);
  // Favourites first: see the note above.
  const nodes = createFigureFlowNodes([...FAVOURITES, ...ORDINARY], t);
  return (
    <main
      className="design-story-page"
      data-design-scene="story-node-favourites"
      data-design-theme={theme}
    >
      <div
        className="story-node-favourites-scene"
        style={{ width: WIDTH, height: HEIGHT, position: "relative" }}
      >
        <ReactFlowProvider>
          <ReactFlow<FigureFlowNode>
            nodes={nodes}
            edges={[]}
            nodeTypes={nodeTypes}
            defaultViewport={{ x: 0, y: 10, zoom: ZOOM }}
            minZoom={ZOOM}
            maxZoom={ZOOM}
            nodesDraggable={false}
            nodesConnectable={false}
            panOnDrag={false}
            zoomOnScroll={false}
            zoomOnPinch={false}
            zoomOnDoubleClick={false}
            proOptions={{ hideAttribution: true }}
          />
        </ReactFlowProvider>
      </div>
    </main>
  );
}
