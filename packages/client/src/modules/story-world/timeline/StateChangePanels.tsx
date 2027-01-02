import { ArrowLeftRight, ChevronDown, ChevronRight, Skull, Undo2, X } from "lucide-react";
import { type ReactNode, type RefObject, useMemo, useState } from "react";
import {
  Button,
  DetailPanel,
  DetailPanelBody,
  DetailPanelFooter,
  DetailPanelTabs,
  IconButton,
  SegmentedControl,
  Select,
  TabPanel,
  TextField,
  useDetailCompact,
} from "../../../design";
import type { Translate } from "../../../i18n";
import { patchPresence } from "../figures/presence";
import {
  patchRelationship,
  relationshipLabelEditor,
  resolveRelationship,
} from "../figures/relationships";
import type { FigureEdge, FigureNode, FigureState, TimelineMoment } from "../model";
import { PresenceBoard } from "./PresenceBoard";
import "./StateChangePanels.css";

type BoardMode = "changes" | "state";

/** What the moment's detail panel is made of; the workspace owns it and the open state. */
export interface MomentPanelProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The moment's name, in the panel's header. */
  title: string;
  /** The "…" of the header. */
  menu: ReactNode;
  /** The moment's form. */
  form: ReactNode;
  /** A refused change, while the panel covers the slim line. */
  notice: ReactNode;
  /** The delete button. */
  footer: ReactNode;
  /** Where the focus goes when the panel closes. */
  returnFocusRef?: RefObject<HTMLElement | null>;
}

export function MomentStateWorkspace({
  state,
  onChange,
  moment,
  slim,
  panel,
  t,
}: {
  state: FigureState;
  onChange: (value: FigureState) => void;
  moment: TimelineMoment;
  /** The slim line above the state changes. */
  slim: ReactNode;
  panel: MomentPanelProps;
  t: Translate;
}) {
  const timeline = state.timeline || [];
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  const [mode, setMode] = useState<BoardMode>("changes");
  const [openSections, setOpenSections] = useState(() => new Set(["relationships"]));
  const [selectedLifeId, setSelectedLifeId] = useState<string | null>(null);
  const compact = useDetailCompact();
  const [panelTab, setPanelTab] = useState<"moment" | "relationship">("moment");
  // Changing the active moment closes its relationship inspector. Adjusted during render, so
  // the old moment's inspector is never painted next to the new moment.
  const [inspectedMomentId, setInspectedMomentId] = useState(moment.id);
  if (inspectedMomentId !== moment.id) {
    setInspectedMomentId(moment.id);
    setSelectedEdgeId(null);
  }

  const lifeNodes = useMemo(
    () => state.nodes.filter((node) => node.type === "person" || node.type === "tier"),
    [state.nodes],
  );
  const places = useMemo(() => state.nodes.filter((node) => node.type === "ort"), [state.nodes]);
  const presence = state.presence ?? [];
  const edgeChanges = state.edges.filter((edge) =>
    edge.versions?.some((version) => version.momentId === moment.id),
  );
  const presenceChanges = presence.filter((entry) => entry.momentId === moment.id);
  const lifeChanges = lifeNodes.filter((node) => node.diedMomentId === moment.id);
  const visibleEdges = mode === "changes" ? edgeChanges : state.edges;
  const selectedEdge = state.edges.find((edge) => edge.id === selectedEdgeId) || null;

  const patchEdge = (edge: FigureEdge, patch: Partial<FigureEdge>) =>
    onChange({
      ...state,
      edges: state.edges.map((item) =>
        item.id === edge.id ? patchRelationship(item, timeline, moment.id, patch) : item,
      ),
    });
  const removeEdgeChange = (edge: FigureEdge) =>
    onChange({
      ...state,
      edges: state.edges.map((item) =>
        item.id === edge.id
          ? {
              ...item,
              versions: item.versions?.filter((version) => version.momentId !== moment.id),
            }
          : item,
      ),
    });
  // A relationship opens the moment's panel on its own tab.
  const openRelationship = (edgeId: string) => {
    setSelectedEdgeId(edgeId);
    setPanelTab("relationship");
    panel.onOpenChange(true);
  };
  const addRelationshipChange = (edgeId: string) => {
    const edge = state.edges.find((item) => item.id === edgeId);
    if (!edge) return;
    patchEdge(edge, {});
    openRelationship(edge.id);
  };
  const markDeath = (nodeId: string) => {
    onChange({
      ...state,
      nodes: state.nodes.map((node) =>
        node.id === nodeId
          ? { ...node, diedMomentId: node.diedMomentId === moment.id ? undefined : moment.id }
          : node,
      ),
    });
    setSelectedLifeId(null);
  };
  const toggleSection = (section: string) =>
    setOpenSections((current) => {
      const next = new Set(current);
      if (next.has(section)) next.delete(section);
      else next.add(section);
      return next;
    });
  const closeInspector = () => setSelectedEdgeId(null);
  const inspector = selectedEdge && (
    <RelationshipInspector
      edge={selectedEdge}
      nodes={state.nodes}
      timeline={timeline}
      momentId={moment.id}
      explicit={edgeChanges.includes(selectedEdge)}
      onPatch={(patch) => patchEdge(selectedEdge, patch)}
      onReset={() => {
        removeEdgeChange(selectedEdge);
        closeInspector();
      }}
      onClose={closeInspector}
      t={t}
    />
  );

  const activeTab = selectedEdge ? panelTab : "moment";
  return (
    <div className={`state-change-layout ${panel.open && !compact ? "has-panel" : ""}`}>
      <main className="state-change-main">
        {slim}
        <ManagerSection
          id="relationships"
          title={t("relationships")}
          count={edgeChanges.length}
          description={
            mode === "changes" ? t("timelineRelationsChanged") : t("timelineRelationsState")
          }
          open={openSections.has("relationships")}
          onToggle={() => toggleSection("relationships")}
        >
          <div className="state-change-mode-row">
            <span>{t("timelineRelationshipView")}</span>
            <SegmentedControl<BoardMode>
              className="state-change-mode"
              label={t("timelineView")}
              value={mode}
              options={[
                { value: "changes", label: t("timelineOnlyChanges") },
                { value: "state", label: t("timelineWholeState") },
              ]}
              onChange={setMode}
              size="compact"
            />
          </div>
          <div className="relationship-add">
            <Select
              className="relationship-add-select"
              label={t("timelineChangeRelation")}
              labelHidden
              defaultValue=""
              onChange={(event) => {
                if (event.target.value) addRelationshipChange(event.target.value);
                event.target.value = "";
              }}
            >
              <option value="">{t("timelineChangeRelation")}</option>
              {state.edges
                .filter((edge) => !edgeChanges.includes(edge))
                .map((edge) => (
                  <option value={edge.id} key={edge.id}>
                    {relationshipName(edge, state.nodes, timeline, moment.id, t)}
                  </option>
                ))}
            </Select>
          </div>
          <div className="relationship-change-list">
            {visibleEdges.map((edge) => (
              <RelationshipCard
                key={edge.id}
                edge={edge}
                nodes={state.nodes}
                timeline={timeline}
                momentId={moment.id}
                explicit={edgeChanges.includes(edge)}
                selected={edge.id === selectedEdgeId}
                onSelect={() => openRelationship(edge.id)}
                t={t}
              />
            ))}
            {!visibleEdges.length && (
              <p className="timeline-section-empty">{t("timelineNoRelationChanges")}</p>
            )}
          </div>
        </ManagerSection>

        <ManagerSection
          id="presence"
          title={t("timelinePresence")}
          count={presenceChanges.length}
          description={t("timelinePresenceHelp")}
          open={openSections.has("presence")}
          onToggle={() => toggleSection("presence")}
        >
          <PresenceBoard
            nodes={lifeNodes}
            places={places}
            presence={presence}
            timeline={timeline}
            momentId={moment.id}
            onPatch={(nodeId, placeId) =>
              onChange({
                ...state,
                presence: patchPresence(presence, nodeId, moment.id, placeId || null),
              })
            }
          />
        </ManagerSection>

        <ManagerSection
          id="life"
          title={t("timelineLife")}
          count={lifeChanges.length}
          description={t("timelineLifeHelp")}
          open={openSections.has("life")}
          onToggle={() => toggleSection("life")}
        >
          <div className="life-event-board">
            <div className="life-event-roster">
              {lifeNodes.map((node) => (
                <Button
                  key={node.id}
                  draggable
                  className={`life-event-person ${selectedLifeId === node.id ? "selected" : ""}`}
                  aria-pressed={selectedLifeId === node.id}
                  onDragStart={(event) =>
                    event.dataTransfer.setData("application/x-quiltor-life", node.id)
                  }
                  onClick={() => setSelectedLifeId((value) => (value === node.id ? null : node.id))}
                >
                  <span className="life-event-person-copy">
                    <strong>{node.name}</strong>
                    <small>{node.type === "tier" ? t("animal") : t("figure")}</small>
                  </span>
                </Button>
              ))}
            </div>
            <Button
              className="death-dropzone"
              appearance="secondary"
              tone="danger"
              icon={<Skull />}
              onDragOver={(event) => event.preventDefault()}
              onDrop={(event) => {
                event.preventDefault();
                const id = event.dataTransfer.getData("application/x-quiltor-life");
                if (id) markDeath(id);
              }}
              onClick={() => selectedLifeId && markDeath(selectedLifeId)}
            >
              <span className="death-dropzone-copy">
                <strong>{t("timelineDeathHere")}</strong>
                <small>
                  {selectedLifeId ? t("timelineDeathSelected") : t("timelineDeathHelp")}
                </small>
              </span>
            </Button>
            {!!lifeChanges.length && (
              <div className="life-change-list">
                {lifeChanges.map((node) => (
                  <Button
                    key={node.id}
                    className="life-change-action"
                    icon={<Skull />}
                    onClick={() => markDeath(node.id)}
                  >
                    <span className="life-change-content">
                      <span className="life-change-copy">
                        <strong>{node.name}</strong>
                        <small>{t("removeDeathMarker")}</small>
                      </span>
                      <X />
                    </span>
                  </Button>
                ))}
              </div>
            )}
          </div>
        </ManagerSection>
      </main>
      <DetailPanel
        className="timeline-panel"
        label={t("timelineInspectorLabel")}
        open={panel.open}
        eyebrow={t("timelineMomentKind")}
        title={panel.title || t("untitled")}
        headerActions={panel.menu}
        closeLabel={t("timelineClosePanel")}
        returnFocusRef={panel.returnFocusRef}
        onClose={() => panel.onOpenChange(false)}
      >
        {selectedEdge ? (
          <DetailPanelTabs
            label={t("timelineInspectorLabel")}
            value={activeTab}
            onValueChange={(value) => setPanelTab(value as "moment" | "relationship")}
            tabs={[
              { value: "moment", label: t("timelineMomentKind") },
              { value: "relationship", label: t("relationship") },
            ]}
          >
            <DetailPanelBody>
              {panel.notice}
              <TabPanel value="moment">{panel.form}</TabPanel>
              <TabPanel value="relationship">{inspector}</TabPanel>
            </DetailPanelBody>
          </DetailPanelTabs>
        ) : (
          <DetailPanelBody>
            {panel.notice}
            {panel.form}
          </DetailPanelBody>
        )}
        <DetailPanelFooter>{panel.footer}</DetailPanelFooter>
      </DetailPanel>
    </div>
  );
}

function ManagerSection({
  id,
  title,
  description,
  count,
  open,
  onToggle,
  children,
}: {
  id: string;
  title: string;
  description: string;
  count: number;
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  const panelId = `timeline-section-${id}`;
  return (
    <section className={`timeline-manager-section ${open ? "open" : ""}`}>
      <header>
        <Button
          appearance="ghost"
          className="timeline-section-toggle"
          aria-label={title}
          aria-expanded={open}
          aria-controls={panelId}
          onClick={onToggle}
          icon={<ChevronDown className="timeline-section-chevron" />}
          iconPosition="end"
        >
          <span className="timeline-section-content">
            <span className="timeline-section-heading">
              <h2>{title}</h2>
              <p>{description}</p>
            </span>
            <span className="section-count">{count}</span>
          </span>
        </Button>
      </header>
      {open && (
        <div id={panelId} className="timeline-section-body">
          {children}
        </div>
      )}
    </section>
  );
}

function RelationshipCard({
  edge,
  nodes,
  timeline,
  momentId,
  explicit,
  selected,
  onSelect,
  t,
}: {
  edge: FigureEdge;
  nodes: FigureNode[];
  timeline: TimelineMoment[];
  momentId: string;
  explicit: boolean;
  selected: boolean;
  onSelect: () => void;
  t: Translate;
}) {
  const current = resolveRelationship(edge, timeline, momentId);
  const index = timeline.findIndex((moment) => moment.id === momentId);
  const before =
    index > 0
      ? resolveRelationship(edge, timeline, timeline[index - 1].id)
      : { ...edge, active: edge.active !== false };
  const from = nodes.find((node) => node.id === current.from),
    to = nodes.find((node) => node.id === current.to);
  const changedLabel = explicit && before.label !== current.label;
  return (
    <Button
      appearance="secondary"
      className={`relationship-change-card ${selected ? "selected" : ""} ${!current.active ? "inactive" : ""}`}
      onClick={onSelect}
      icon={<ChevronRight />}
      iconPosition="end"
    >
      <span className="relationship-card-main">
        <span className="change-badge">
          {explicit
            ? current.active
              ? t("timelineChange")
              : t("timelineEndsHere")
            : t("timelineInheritedBadge")}
        </span>
        <strong>
          {from?.name || t("unknown")} <i>{current.directed ? "→" : "↔"}</i>{" "}
          {to?.name || t("unknown")}
        </strong>
        <small>
          {changedLabel
            ? t("timelineChangedLabel", {
                before: before.label || t("timelineNoLabel"),
                after: current.label || t("timelineNoLabel"),
              })
            : current.label || t("timelineWithoutLabel")}
        </small>
      </span>
    </Button>
  );
}

function RelationshipInspector({
  edge,
  nodes,
  timeline,
  momentId,
  explicit,
  onPatch,
  onReset,
  onClose,
  t,
}: {
  edge: FigureEdge;
  nodes: FigureNode[];
  timeline: TimelineMoment[];
  momentId: string;
  explicit: boolean;
  onPatch: (patch: Partial<FigureEdge>) => void;
  onReset: () => void;
  onClose: () => void;
  t: Translate;
}) {
  const resolved = resolveRelationship(edge, timeline, momentId);
  const labelEditor = relationshipLabelEditor(edge, timeline, momentId);
  const from = nodes.find((node) => node.id === resolved.from),
    to = nodes.find((node) => node.id === resolved.to);
  return (
    <section className="state-change-inspector" aria-label={t("relationship")}>
      <header>
        <div>
          <span>{t("relationship")}</span>
          <strong>
            {from?.name || t("unknown")} {resolved.directed ? "→" : "↔"} {to?.name || t("unknown")}
          </strong>
        </div>
        <IconButton label={t("timelineCloseRelation")} icon={<X />} onClick={onClose} />
      </header>
      <div className="state-change-inspector-body">
        <TextField
          fieldClassName="relationship-label-field"
          label={t("timelineLabelFromHere")}
          value={labelEditor.value}
          placeholder={
            labelEditor.inherited
              ? t("timelineInherited", { value: labelEditor.inherited })
              : t("relationship")
          }
          disabled={!resolved.active}
          onChange={(event) => onPatch({ label: event.target.value })}
        />
        <div className="relationship-inspector-actions">
          <Button
            className="relationship-inspector-action"
            aria-pressed={resolved.active}
            onClick={() => onPatch({ active: !resolved.active })}
          >
            {resolved.active ? t("timelineAppliesHere") : t("timelineEndsHere")}
          </Button>
          <Button
            className="relationship-inspector-action"
            aria-pressed={!!resolved.directed}
            disabled={!resolved.active}
            onClick={() => onPatch({ directed: !resolved.directed })}
          >
            {resolved.directed ? t("directed") : t("undirected")}
          </Button>
          <Button
            className="relationship-inspector-action"
            disabled={!resolved.active || !resolved.directed}
            onClick={() => onPatch({ from: resolved.to, to: resolved.from })}
            icon={<ArrowLeftRight />}
          >
            {t("reverseDirection")}
          </Button>
        </div>
        {explicit ? (
          <Button className="reset-inheritance" onClick={onReset} icon={<Undo2 />}>
            <span className="reset-inheritance-copy">
              <span>{t("timelineRemoveOwn")}</span>
              <small>{t("timelineInheritPrevious")}</small>
            </span>
          </Button>
        ) : (
          <p className="inherited-note">{t("timelineInheritedHelp")}</p>
        )}
      </div>
    </section>
  );
}

function relationshipName(
  edge: FigureEdge,
  nodes: FigureNode[],
  timeline: TimelineMoment[],
  momentId: string,
  t: Translate,
) {
  const current = resolveRelationship(edge, timeline, momentId),
    from = nodes.find((node) => node.id === current.from),
    to = nodes.find((node) => node.id === current.to);
  return `${from?.name || t("unknown")} ${current.directed ? "→" : "↔"} ${to?.name || t("unknown")} · ${current.label || t("timelineNoLabel")}`;
}
