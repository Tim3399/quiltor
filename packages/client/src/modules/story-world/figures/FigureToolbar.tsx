import {
  Clock3,
  Download,
  Grid3X3,
  LayoutGrid,
  Link2,
  MapPin,
  MoreHorizontal,
  Plus,
  Upload,
  Waypoints,
} from "lucide-react";
import { useRef, useState } from "react";
import {
  ConfirmDialog,
  DropdownMenu,
  MenuItem,
  MenuSeparator,
  TextField,
  Toast,
  ToolbarButton,
  UndoRedoControls,
  useMediaMatch,
  WorkspaceToolbar,
  WorkspaceToolbarActions,
  WorkspaceToolbarCreateButton,
  WorkspaceToolbarGroup,
  WorkspaceToolbarTitle,
} from "../../../design";
import { useI18n } from "../../../i18n";
import { applicationErrorMessage } from "../../../platform";
import type { FigureKind, FigureState } from "../model";
import { countBoardElements } from "./figureCanvasModel";
import { parseFigureState, saveFigureProfiles, saveFigureState } from "./figureTransfer";
import { FIGURE_ELEMENT_TYPES } from "./figureTypes";
import "./FigureToolbar.css";

export type FigureToolbarProps = {
  state: FigureState;
  connecting: boolean;
  snapToGrid: boolean;
  relationshipsVisible: boolean;
  timelineOpen: boolean;
  journeyOverlayOpen: boolean;
  canUndo: boolean;
  canRedo: boolean;
  onAddNode: (kind: FigureKind) => void;
  onConnectingChange: (value: boolean) => void;
  onSnapToGridChange: (value: boolean) => void;
  onAlignAllNodes: () => void;
  onRelationshipsVisibleChange: (value: boolean) => void;
  onTimelineOpenChange: (value: boolean) => void;
  onJourneyOverlayOpenChange: (value: boolean) => void;
  onUndo?: () => void;
  onRedo?: () => void;
  onImport: (state: FigureState) => void;
};

/* Below this width the row of nine 44px controls no longer fits. There the paths toggle waits in
   "Verwalten" as a checked item; "Beziehungen", "Zeit" and "Verbinden" keep their place (T-258,
   T-328, D-262). 479px takes in every phone width up to 478px (one control more than before needs the room). */
const NARROW_TOOLBAR_QUERY = "(max-width: 479px)";
/* With undo and redo in the row down to 320px, the relationships toggle too waits in "Verwalten"
   on the smallest phones (T-258, D-881): the row must not push the menu itself out of view. */
const TINY_TOOLBAR_QUERY = "(max-width: 379px)";

export function FigureToolbar({
  state,
  connecting,
  snapToGrid,
  relationshipsVisible,
  timelineOpen,
  journeyOverlayOpen,
  canUndo,
  canRedo,
  onAddNode,
  onConnectingChange,
  onSnapToGridChange,
  onAlignAllNodes,
  onRelationshipsVisibleChange,
  onTimelineOpenChange,
  onJourneyOverlayOpenChange,
  onUndo,
  onRedo,
  onImport,
}: FigureToolbarProps) {
  const { t } = useI18n();
  const [pendingImport, setPendingImport] = useState<FigureState | null>(null);
  const [importError, setImportError] = useState("");
  const [exportError, setExportError] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const narrow = useMediaMatch(NARROW_TOOLBAR_QUERY);
  const tiny = useMediaMatch(TINY_TOOLBAR_QUERY);
  const viewItems = (
    <>
      <MenuItem
        icon={<Grid3X3 />}
        checked={snapToGrid}
        label={t("gridToggle")}
        onSelect={() => onSnapToGridChange(!snapToGrid)}
      />
      <MenuItem
        disabled={!state.nodes.length}
        icon={<LayoutGrid />}
        label={t("arrangeGrid")}
        onSelect={onAlignAllNodes}
      />
      {/* Below the phone width the row has no room for the paths toggle (T-258). */}
      {tiny && (
        <MenuItem
          icon={<Waypoints />}
          checked={relationshipsVisible}
          disabled={!state.edges.length}
          label={t("relationshipsToggle")}
          onSelect={() => onRelationshipsVisibleChange(!relationshipsVisible)}
        />
      )}
      {narrow && (
        <MenuItem
          icon={<MapPin />}
          checked={journeyOverlayOpen}
          label={t("pathsToggle")}
          onSelect={() => onJourneyOverlayOpenChange(!journeyOverlayOpen)}
        />
      )}
    </>
  );

  const runExport = (task: Promise<void>) => {
    void task
      .then(() => setExportError(""))
      .catch((error) => setExportError(applicationErrorMessage(error)));
  };
  const importState = async (file?: File) => {
    if (!file) return;
    try {
      setPendingImport(parseFigureState(await file.text()));
      setImportError("");
    } catch {
      setImportError(t("invalidDiagramFile"));
    }
    if (input.current) input.current.value = "";
  };

  return (
    <>
      <WorkspaceToolbar className="figure-toolbar" label={t("figuresWorld")}>
        <WorkspaceToolbarTitle
          title={t("figuresWorld")}
          detail={
            <>
              {t("nElements", { n: countBoardElements(state.nodes) })} ·{" "}
              {t("nRelationships", { n: state.edges.length })}
            </>
          }
        />
        <WorkspaceToolbarActions
          create={
            <WorkspaceToolbarGroup className="figure-create-group" label={t("createElementMenu")}>
              <DropdownMenu
                label={t("createElementMenu")}
                renderTrigger={({ ref, ...triggerProps }) => (
                  <WorkspaceToolbarCreateButton ref={ref} {...triggerProps} label={t("element")} />
                )}
              >
                {FIGURE_ELEMENT_TYPES.map((type) => (
                  <MenuItem
                    key={type.kind}
                    icon={<Plus />}
                    label={t(type.label)}
                    onSelect={() => onAddNode(type.kind)}
                  />
                ))}
              </DropdownMenu>
            </WorkspaceToolbarGroup>
          }
          view={
            <>
              <WorkspaceToolbarGroup label={t("connect")}>
                <ToolbarButton
                  label={t("connect")}
                  collapseAt="medium"
                  icon={<Link2 />}
                  aria-pressed={connecting}
                  onClick={() => {
                    onConnectingChange(!connecting);
                    if (!connecting) onRelationshipsVisibleChange(true);
                  }}
                />
              </WorkspaceToolbarGroup>
              {/* Visible and stateful rather than a menu entry (T-328): the strip is docked above
                  the canvas now, and this is the one way to show or hide it. */}
              <WorkspaceToolbarGroup label={t("timeToggle")}>
                <ToolbarButton
                  label={t("timeToggle")}
                  collapseAt="medium"
                  icon={<Clock3 />}
                  aria-pressed={timelineOpen}
                  onClick={() => onTimelineOpenChange(!timelineOpen)}
                />
              </WorkspaceToolbarGroup>
              {!tiny && (
                <WorkspaceToolbarGroup label={t("relationshipsToggle")}>
                  <ToolbarButton
                    label={t("relationshipsToggle")}
                    collapseAt="medium"
                    icon={<Waypoints />}
                    disabled={!state.edges.length}
                    aria-pressed={relationshipsVisible}
                    onClick={() => onRelationshipsVisibleChange(!relationshipsVisible)}
                  />
                </WorkspaceToolbarGroup>
              )}
              {!narrow && (
                <WorkspaceToolbarGroup label={t("pathsToggle")}>
                  <ToolbarButton
                    label={t("pathsToggle")}
                    collapseAt="medium"
                    icon={<MapPin />}
                    aria-pressed={journeyOverlayOpen}
                    onClick={() => onJourneyOverlayOpenChange(!journeyOverlayOpen)}
                  />
                </WorkspaceToolbarGroup>
              )}
            </>
          }
          history={
            <WorkspaceToolbarGroup label={t("figuresHistoryLabel")}>
              <UndoRedoControls
                label={t("figuresHistoryLabel")}
                undoLabel={t("undoDiagram")}
                redoLabel={t("redoDiagram")}
                canUndo={canUndo}
                canRedo={canRedo}
                onUndo={() => onUndo?.()}
                onRedo={() => onRedo?.()}
              />
            </WorkspaceToolbarGroup>
          }
          actions={
            <WorkspaceToolbarGroup label={t("figureManageMenu")}>
              <DropdownMenu
                label={t("figureManageMenu")}
                renderTrigger={({ ref, ...triggerProps }) => (
                  <ToolbarButton
                    ref={ref}
                    {...triggerProps}
                    label={t("figureManageMenu")}
                    icon={<MoreHorizontal />}
                    labelMode="hidden"
                    size="regular"
                  />
                )}
              >
                {viewItems}
                <MenuSeparator />
                <MenuItem
                  icon={<Download />}
                  label={t("profiles")}
                  onSelect={() => runExport(saveFigureProfiles(state, t))}
                />
                <MenuItem
                  icon={<Download />}
                  label="JSON"
                  onSelect={() => runExport(saveFigureState(state, t))}
                />
                <MenuSeparator />
                <MenuItem
                  icon={<Upload />}
                  label={t("import")}
                  onSelect={() => input.current?.click()}
                />
              </DropdownMenu>
              <TextField
                ref={input}
                fieldClassName="figure-import-field"
                label={t("import")}
                labelHidden
                hidden
                type="file"
                accept="application/json"
                onChange={(event) => void importState(event.target.files?.[0])}
              />
            </WorkspaceToolbarGroup>
          }
        />
      </WorkspaceToolbar>
      {importError && (
        <Toast
          className="story-world-toast"
          tone="danger"
          title={importError}
          dismissLabel={t("closeMessage")}
          onDismiss={() => setImportError("")}
        />
      )}
      {exportError && (
        <Toast
          className="story-world-toast"
          tone="danger"
          title={exportError}
          dismissLabel={t("closeMessage")}
          onDismiss={() => setExportError("")}
        />
      )}
      {pendingImport && (
        <ConfirmDialog
          title={t("importDiagram")}
          description={t("importDiagramDescription", {
            nodes: pendingImport.nodes.length,
            edges: pendingImport.edges.length,
          })}
          closeLabel={t("closeDialog")}
          cancelLabel={t("cancel")}
          confirmLabel={t("importAction")}
          onConfirm={() => {
            onImport(pendingImport);
            setPendingImport(null);
          }}
          onClose={() => setPendingImport(null)}
        />
      )}
    </>
  );
}
