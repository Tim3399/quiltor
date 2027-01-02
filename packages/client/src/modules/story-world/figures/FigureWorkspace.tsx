import { ReactFlowProvider } from "@xyflow/react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Checkbox, ConfirmDialog, DetailPanel, DetailPanelBody, Toast } from "../../../design";
import { useI18n } from "../../../i18n";
import { deleteConfirmProps } from "../../../shared";
import { useChangeAhead, useLatest } from "../../../shared/hooks/useLatest";
import { useWorkspaceKeydown } from "../../../shared/hooks/useWorkspaceKeydown";
import { uid } from "../../../shared/id";
import { GraphEdgeInspector, graphEdgeLineStyle, graphRelationshipKind } from "../../graph";
import type { Manuscript } from "../../manuscript";
import { cardOf } from "../cardFocus";
import type {
  FigureEdge,
  FigureKind,
  FigureNode,
  FigureState,
  PresenceEntry,
  TimelineMoment,
} from "../model";
import { timelineMomentUsageText } from "../timeline/MomentHeader";
import { insertTimelineMoment, removeTimelineMoment } from "../timeline/order";
import { chaptersUsingTimelineMoment } from "../timeline/TimelineWorkspace";
import { FigureCanvas } from "./FigureCanvas";
import { FigureInspector } from "./FigureInspector";
import { FigureNodeContextMenu, type FigureNodeMenuState } from "./FigureNodeContextMenu";
import { FigureToolbar } from "./FigureToolbar";
import { belongsOnFigureBoard, countBoardElements } from "./figureCanvasModel";
import { isShownKind, kindOf, useFigureTypeFilter } from "./figureTypeFilter";
import { FIGURE_ELEMENT_TYPES } from "./figureTypes";
import { prunePresence } from "./presence";
import {
  kindLabel,
  patchRelationship,
  relationshipConflicts,
  relationshipInspectorLabels,
  relationshipLabelEditor,
  resolveRelationship,
} from "./relationships";
import { TimelineStrip } from "./TimelineStrip";
import { useDockedStripOffset } from "./useDockedStripOffset";
import { useFigureCanvas } from "./useFigureCanvas";
import { WorldOverviewPanel } from "./WorldOverviewPanel";

const EMPTY_TIMELINE: TimelineMoment[] = [];
const EMPTY_PRESENCE: PresenceEntry[] = [];

export type FigureWorkspaceProps = {
  state: FigureState;
  worldId?: string;
  onChange: (value: FigureState) => void;
  targetId?: string;
  targetRequestId?: number;
  onUndo?: () => void;
  onRedo?: () => void;
  canUndo?: boolean;
  canRedo?: boolean;
  /** Chapters anchor their story time on moments; a moment in use must not be deleted here. */
  manuscript?: Readonly<Manuscript>;
};

export function FigureWorkspace(props: FigureWorkspaceProps) {
  return (
    <ReactFlowProvider>
      <FigureWorkspaceInner {...props} />
    </ReactFlowProvider>
  );
}

function FigureWorkspaceInner({
  state,
  worldId,
  onChange,
  targetId,
  targetRequestId,
  onUndo,
  onRedo,
  canUndo = false,
  canRedo = false,
  manuscript,
}: FigureWorkspaceProps) {
  const { t } = useI18n();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  // The entry of the figure's list that opened a relationship: the relationship's panel takes the
  // focus and hands it back there. A new object per opening, so the same entry works twice.
  const [openedFrom, setOpenedFrom] = useState<{ entry: HTMLElement } | null>(null);
  const edgePanelRef = useRef<HTMLElement>(null);
  const [connecting, setConnecting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [relationshipsVisible, setRelationshipsVisible] = useState(true);
  const typeFilter = useFigureTypeFilter(worldId);
  const { hidden: hiddenKinds, setKindHidden, showAll: showAllKinds } = typeFilter;
  const [nodeMenu, setNodeMenu] = useState<FigureNodeMenuState | null>(null);
  const [activeMomentId, setActiveMomentId] = useState<string | null>(null);
  const [timelineOpen, setTimelineOpen] = useState(() => !!state.timeline?.length);
  const [journeyOverlayOpen, setJourneyOverlayOpen] = useState(() => !!state.presence?.length);
  const [playing, setPlaying] = useState(false);
  const [deleteMoment, setDeleteMoment] = useState<TimelineMoment | null>(null);
  const [connectionError, setConnectionError] = useState("");
  const latestStateRef = useLatest(state);
  const changeState = useChangeAhead(latestStateRef, onChange);

  const selected = state.nodes.find((node) => node.id === selectedId) ?? null;
  const timeline = state.timeline ?? EMPTY_TIMELINE;
  const presence = state.presence ?? EMPTY_PRESENCE;
  const selectedEdge = state.edges.find((edge) => edge.id === selectedEdgeId) ?? null;
  const resolvedSelectedEdge = selectedEdge
    ? resolveRelationship(selectedEdge, timeline, activeMomentId)
    : null;
  const visibleSelectedEdge = resolvedSelectedEdge?.active ? resolvedSelectedEdge : null;
  const selectedEdgeLabel = selectedEdge
    ? relationshipLabelEditor(selectedEdge, timeline, activeMomentId)
    : null;
  const inspectorOpen = Boolean(selected || visibleSelectedEdge);
  const chaptersUsingMoment = (momentId: string) =>
    manuscript ? chaptersUsingTimelineMoment(manuscript, momentId) : [];
  const activeMomentChapters = activeMomentId ? chaptersUsingMoment(activeMomentId) : [];
  // An element that is asked for shows itself: its type is shown again (T-664). Read through
  // a ref, so the callbacks below keep their identity.
  const revealKindRef = useLatest((id: string) => {
    const node = latestStateRef.current.nodes.find((candidate) => candidate.id === id);
    if (node) setKindHidden(kindOf(node), false);
  });
  const selectNode = useCallback((id: string) => {
    revealKindRef.current(id);
    setSelectedId(id);
    setSelectedEdgeId(null);
  }, []);
  const hideKind = (kind: FigureKind, hide: boolean) => {
    setKindHidden(kind, hide);
    if (!hide) return;
    if (selected && kindOf(selected) === kind) setSelectedId(null);
    const ofKind = (id: string) =>
      state.nodes.some((node) => node.id === id && kindOf(node) === kind);
    if (selectedEdge && (ofKind(selectedEdge.from) || ofKind(selectedEdge.to))) {
      setSelectedEdgeId(null);
    }
  };
  const edgePanelOpen = Boolean(visibleSelectedEdge);
  const nodeName = (id: string) => state.nodes.find((node) => node.id === id)?.name ?? t("unknown");
  const relationshipEnds = (edge: FigureEdge) =>
    `${nodeName(edge.from)} ${edge.directed ? "→" : "↔"} ${nodeName(edge.to)}`;
  if (openedFrom && !edgePanelOpen) setOpenedFrom(null);
  useEffect(() => {
    if (!openedFrom) return;
    edgePanelRef.current?.focus();
    return () => {
      // The focus went with the panel. Anywhere else it was put there on purpose and stays.
      if (document.activeElement === document.body) openedFrom.entry.focus();
    };
  }, [openedFrom]);
  const closeNodeMenu = useCallback(() => setNodeMenu(null), []);
  // Stable, because the board places every edge label again when it changes: an inline
  // handler did that on every zoom step and handed React Flow all edges anew (T-372).
  const selectEdge = useCallback((id: string) => {
    if (latestStateRef.current.edges.some((edge) => edge.id === id)) setSelectedEdgeId(id);
  }, []);
  const canvas = useFigureCanvas({
    state,
    onChange,
    selected,
    timeline,
    presence,
    activeMomentId,
    journeyOverlayOpen,
    relationshipsVisible,
    hiddenKinds,
    selectedEdgeId,
    onSelectNode: selectNode,
    onDeselectNode: () => setSelectedId(null),
    onSelectEdge: setSelectedEdgeId,
    onStopConnecting: () => setConnecting(false),
    onEnsureRelationshipsVisible: () => setRelationshipsVisible(true),
    onConnectionError: setConnectionError,
  });
  const timelineStripRef = useRef<HTMLElement>(null);
  useDockedStripOffset(timelineStripRef, timelineOpen, canvas.shiftViewport);
  // Read only, by the navigation-target effect.
  const centerOnNodeRef = useLatest(canvas.centerOnNode);

  useWorkspaceKeydown((event) => {
    if (event.key !== "Escape") return;
    setConnecting(false);
    setNodeMenu(null);
    setSelectedEdgeId(null);
  });
  useEffect(() => {
    // The ID is an event identity: a newer request must replay selection even when its target is
    // textually identical to the previous request.
    void targetRequestId;
    if (!targetId) return;
    const current = latestStateRef.current;
    const item = current.nodes.find((node) => node.id === targetId);
    if (item) {
      revealKindRef.current(targetId);
      setSelectedId(targetId);
      setSelectedEdgeId(null);
      centerOnNodeRef.current(item);
      return;
    }
    if ((current.timeline ?? EMPTY_TIMELINE).some((moment) => moment.id === targetId)) {
      setActiveMomentId(targetId);
      setTimelineOpen(true);
    }
  }, [targetId, targetRequestId]);
  // Playback ends on the last moment. Stopping is adjusted during render, so the strip never
  // paints a "playing" state on a moment that has nothing left to advance to.
  const playbackIndex = activeMomentId
    ? timeline.findIndex((moment) => moment.id === activeMomentId)
    : -1;
  const playbackAtEnd = playing && timeline.length > 0 && playbackIndex >= timeline.length - 1;
  if (playbackAtEnd) setPlaying(false);
  useEffect(() => {
    if (!playing || !timeline.length || playbackAtEnd) return;
    const timer = window.setTimeout(() => setActiveMomentId(timeline[playbackIndex + 1].id), 1500);
    return () => window.clearTimeout(timer);
  }, [playing, playbackAtEnd, playbackIndex, timeline]);

  const patchNode = (id: string, patch: Partial<FigureNode>) =>
    changeState((current) => ({
      ...current,
      nodes: current.nodes.map((node) => (node.id === id ? { ...node, ...patch } : node)),
    }));
  const patchSelectedEdge = (patch: Partial<FigureEdge>) => {
    if (!selectedEdge) return;
    changeState((current) => ({
      ...current,
      edges: current.edges.map((edge) =>
        edge.id === selectedEdge.id
          ? patchRelationship(edge, current.timeline ?? EMPTY_TIMELINE, activeMomentId, patch)
          : edge,
      ),
    }));
  };
  const edgeConflict = (
    edge: FigureEdge & { active: boolean },
    patch: Pick<FigureEdge, "from" | "to" | "directed">,
  ) => relationshipConflicts(state.edges, timeline, activeMomentId, edge.id, patch);
  const toggleEdgeConflict = visibleSelectedEdge
    ? edgeConflict(visibleSelectedEdge, {
        from: visibleSelectedEdge.from,
        to: visibleSelectedEdge.to,
        directed: !visibleSelectedEdge.directed,
      })
    : false;
  const reverseEdgeConflict = visibleSelectedEdge?.directed
    ? edgeConflict(visibleSelectedEdge, {
        from: visibleSelectedEdge.to,
        to: visibleSelectedEdge.from,
        directed: true,
      })
    : false;
  const removeSelected = () => {
    if (!selected) return;
    const remainingNodes = state.nodes.filter((node) => node.id !== selected.id);
    onChange({
      ...state,
      nodes: remainingNodes,
      edges: state.edges.filter((edge) => edge.from !== selected.id && edge.to !== selected.id),
      presence: prunePresence(presence, remainingNodes, timeline),
    });
    setSelectedId(null);
  };

  return (
    <section className="figure-workspace" aria-label={t("figuresAndRelationsLabel")}>
      <FigureToolbar
        state={state}
        connecting={connecting}
        snapToGrid={canvas.snapToGrid}
        relationshipsVisible={relationshipsVisible}
        timelineOpen={timelineOpen}
        journeyOverlayOpen={journeyOverlayOpen}
        canUndo={canUndo}
        canRedo={canRedo}
        hiddenKinds={hiddenKinds}
        onKindHiddenChange={hideKind}
        onShowAllKinds={showAllKinds}
        onAddNode={(kind) => {
          setKindHidden(kind, false);
          canvas.addNode(kind);
        }}
        onConnectingChange={setConnecting}
        onSnapToGridChange={canvas.setSnapToGrid}
        onAlignAllNodes={canvas.alignAllNodes}
        onRelationshipsVisibleChange={(visible) => {
          setRelationshipsVisible(visible);
          if (!visible) setSelectedEdgeId(null);
        }}
        onTimelineOpenChange={setTimelineOpen}
        onJourneyOverlayOpenChange={setJourneyOverlayOpen}
        onUndo={onUndo}
        onRedo={onRedo}
        onImport={(imported) => {
          onChange(imported);
          setSelectedId(null);
          setSelectedEdgeId(null);
        }}
      />
      <div className={`figure-layout${inspectorOpen ? "" : " layout-without-inspector"}`}>
        <WorldOverviewPanel
          state={state}
          worldId={worldId}
          selectedId={selectedId}
          onSelect={selectNode}
          onReveal={canvas.centerOnNode}
        />
        <div className="figure-stage">
          {timelineOpen && (
            <TimelineStrip
              rootRef={timelineStripRef}
              timeline={timeline}
              activeId={activeMomentId}
              playing={playing}
              onPlay={() => {
                if (!timeline.length) return;
                if (playing) {
                  setPlaying(false);
                  return;
                }
                if (!activeMomentId || activeMomentId === timeline.at(-1)?.id) {
                  setActiveMomentId(timeline[0].id);
                }
                setPlaying(true);
              }}
              onSelect={(id) => {
                setPlaying(false);
                setActiveMomentId(id);
              }}
              onAdd={(title, date) => {
                const moment = { id: uid("t"), title, ...(date ? { date } : {}) };
                onChange({
                  ...state,
                  timeline: insertTimelineMoment(timeline, moment, timeline.length),
                });
                setActiveMomentId(moment.id);
              }}
              onPatch={(id, patch) =>
                onChange({
                  ...state,
                  timeline: timeline.map((moment) =>
                    moment.id === id ? { ...moment, ...patch } : moment,
                  ),
                })
              }
              onDelete={(moment) => {
                if (!chaptersUsingMoment(moment.id).length) setDeleteMoment(moment);
              }}
              deleteBlockedReason={
                activeMomentChapters.length
                  ? timelineMomentUsageText(t, activeMomentChapters)
                  : undefined
              }
            />
          )}
          <FigureCanvas
            controller={canvas}
            filter={
              hiddenKinds.size
                ? {
                    hiddenTypes: FIGURE_ELEMENT_TYPES.filter(({ kind }) =>
                      hiddenKinds.has(kind),
                    ).map(({ label }) => t(label)),
                    allHidden:
                      countBoardElements(state.nodes) > 0 &&
                      !state.nodes.some(
                        (node) => belongsOnFigureBoard(node) && isShownKind(node, hiddenKinds),
                      ),
                    onShowAll: showAllKinds,
                  }
                : undefined
            }
            connecting={connecting}
            playing={playing}
            onCancelConnecting={() => setConnecting(false)}
            onSelectEdge={selectEdge}
            onOpenNodeMenu={(node, x, y, trigger) => {
              selectNode(node.id);
              setNodeMenu({ id: node.id, x, y, trigger });
            }}
            onClearSelection={() => {
              setSelectedId(null);
              setSelectedEdgeId(null);
              setNodeMenu(null);
            }}
          />
        </div>
        <DetailPanel
          className="figure-inspector"
          label={t("figureInspectorLabel")}
          open={inspectorOpen}
          eyebrow={
            edgePanelOpen ? t("relationship") : selected ? kindLabel(selected.type, t) : undefined
          }
          title={
            edgePanelOpen && visibleSelectedEdge
              ? relationshipEnds(visibleSelectedEdge)
              : selected?.name
          }
          closeLabel={t("closeSelection")}
          // The card that was selected gets the focus back; a relationship's panel hands it to
          // the entry of the list instead (below), so it asks nothing here.
          returnFocus={() => (edgePanelOpen ? null : cardOf(selected?.id))}
          onClose={() => {
            if (edgePanelOpen) setSelectedEdgeId(null);
            else setSelectedId(null);
          }}
        >
          {selected && (
            <FigureInspector
              figure={selected}
              state={state}
              activeMomentId={activeMomentId}
              hidden={edgePanelOpen}
              onPatch={(patch) => patchNode(selected.id, patch)}
              onState={onChange}
              onDelete={() => setConfirmDelete(true)}
              onOpenEdge={(id, entry) => {
                setRelationshipsVisible(true);
                setSelectedEdgeId(id);
                setOpenedFrom({ entry });
              }}
              onSelectMoment={(id) => {
                setPlaying(false);
                setActiveMomentId(id);
              }}
            />
          )}
          {visibleSelectedEdge && selectedEdgeLabel && (
            <DetailPanelBody>
              <GraphEdgeInspector
                embedded
                panelRef={edgePanelRef}
                sourceLabel={nodeName(visibleSelectedEdge.from)}
                targetLabel={nodeName(visibleSelectedEdge.to)}
                value={selectedEdgeLabel.value}
                directed={!!visibleSelectedEdge.directed}
                lineStyle={graphEdgeLineStyle(visibleSelectedEdge)}
                color={
                  visibleSelectedEdge.color ??
                  (visibleSelectedEdge.style === "gold" ? "gold" : "auto")
                }
                semanticControls={
                  <Checkbox
                    containerClassName="graph-edge-inspector__kinship"
                    label={t("kinship")}
                    hint={t("kinshipHint")}
                    checked={graphRelationshipKind(visibleSelectedEdge) === "kinship"}
                    onChange={(event) =>
                      patchSelectedEdge({
                        relationshipKind: event.target.checked ? "kinship" : "general",
                      })
                    }
                  />
                }
                labels={{
                  ...relationshipInspectorLabels(t),
                  label: t("nameRelationship"),
                  labelPlaceholder: t("nameRelationship"),
                  reverse: t("reverseDirection"),
                }}
                labelPlaceholder={selectedEdgeLabel.inherited || t("nameRelationship")}
                toggleConflict={toggleEdgeConflict}
                reverseConflict={reverseEdgeConflict}
                onLabelChange={(label) => patchSelectedEdge({ label })}
                onLineStyleChange={(lineStyle) => patchSelectedEdge({ lineStyle })}
                onColorChange={(color) => patchSelectedEdge({ color })}
                onDirectedChange={(directed) => {
                  if (toggleEdgeConflict) return;
                  patchSelectedEdge({ directed: directed });
                }}
                onReverse={() => {
                  if (reverseEdgeConflict) return;
                  patchSelectedEdge({
                    from: visibleSelectedEdge.to,
                    to: visibleSelectedEdge.from,
                  });
                }}
              />
            </DetailPanelBody>
          )}
        </DetailPanel>
      </div>
      <FigureNodeContextMenu
        menu={nodeMenu}
        nodes={state.nodes}
        onClose={closeNodeMenu}
        onOpenInspector={(id) => {
          setSelectedId(id);
          setNodeMenu(null);
        }}
        onConnect={(id) => {
          setSelectedId(id);
          setConnecting(true);
          setNodeMenu(null);
        }}
        onPatch={patchNode}
      />
      {connectionError && (
        <Toast
          className="story-world-toast"
          tone="danger"
          title={connectionError}
          dismissLabel={t("closeMessage")}
          onDismiss={() => setConnectionError("")}
        />
      )}
      {selected && confirmDelete && (
        <ConfirmDialog
          {...deleteConfirmProps(
            t,
            t("deleteKind").replace("{kind}", kindLabel(selected.type, t)),
            t("deleteElementDescription", { name: selected.name }),
          )}
          onConfirm={removeSelected}
          onClose={() => setConfirmDelete(false)}
        />
      )}
      {deleteMoment && (
        <ConfirmDialog
          {...deleteConfirmProps(
            t,
            t("deleteMoment"),
            t("deleteTimeMomentDescription", { title: deleteMoment.title }),
          )}
          onConfirm={() => {
            if (chaptersUsingMoment(deleteMoment.id).length) {
              setDeleteMoment(null);
              return;
            }
            onChange({
              ...state,
              timeline: removeTimelineMoment(timeline, deleteMoment.id),
              edges: state.edges.map((edge) => ({
                ...edge,
                versions: edge.versions?.filter((version) => version.momentId !== deleteMoment.id),
              })),
              nodes: state.nodes.map((node) =>
                node.diedMomentId === deleteMoment.id ? { ...node, diedMomentId: undefined } : node,
              ),
              presence: presence.filter((entry) => entry.momentId !== deleteMoment.id),
            });
            if (activeMomentId === deleteMoment.id) setActiveMomentId(null);
          }}
          onClose={() => setDeleteMoment(null)}
        />
      )}
    </section>
  );
}
