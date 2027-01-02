import {
  Clock3,
  Download,
  Funnel,
  Grid3X3,
  LayoutGrid,
  Link2,
  MapPin,
  MoreHorizontal,
  Plus,
  Upload,
} from "lucide-react";
import { useRef, useState } from "react";
import {
  ConfirmDialog,
  DropdownMenu,
  MenuItem,
  MenuSeparator,
  MenuSubmenu,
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
import { belongsOnFigureBoard, countBoardElements } from "./figureCanvasModel";
import { parseFigureState, saveFigureProfiles, saveFigureState } from "./figureTransfer";
import { type HiddenKinds, isShownKind } from "./figureTypeFilter";
import { FIGURE_ELEMENT_TYPES, FIGURE_KIND_ICON } from "./figureTypes";
import "./FigureToolbar.css";

export type FigureToolbarProps = {
  state: FigureState;
  connecting: boolean;
  snapToGrid: boolean;
  relationshipsVisible: boolean;
  hiddenKinds: HiddenKinds;
  timelineOpen: boolean;
  journeyOverlayOpen: boolean;
  canUndo: boolean;
  canRedo: boolean;
  onAddNode: (kind: FigureKind) => void;
  onKindHiddenChange: (kind: FigureKind, hidden: boolean) => void;
  onShowAllKinds: () => void;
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
/* The type filter is a tenth control: below this width it waits in "Verwalten" as a submenu
   (T-664). */
const FILTER_TOOLBAR_QUERY = "(max-width: 559px)";

export function FigureToolbar({
  state,
  connecting,
  snapToGrid,
  relationshipsVisible,
  hiddenKinds,
  timelineOpen,
  journeyOverlayOpen,
  canUndo,
  canRedo,
  onAddNode,
  onKindHiddenChange,
  onShowAllKinds,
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
  const filterInMenu = useMediaMatch(FILTER_TOOLBAR_QUERY);
  const shownCount = state.nodes.filter(
    (node) => belongsOnFigureBoard(node) && isShownKind(node, hiddenKinds),
  ).length;
  const totalCount = countBoardElements(state.nodes);
  const typeItems = (
    <>
      {FIGURE_ELEMENT_TYPES.map(({ kind, label }) => {
        const Icon = FIGURE_KIND_ICON[kind];
        return (
          <MenuItem
            key={kind}
            icon={<Icon />}
            checked={!hiddenKinds.has(kind)}
            closeOnSelect={false}
            label={t(label)}
            onSelect={() => onKindHiddenChange(kind, !hiddenKinds.has(kind))}
          />
        );
      })}
      <MenuSeparator />
      <MenuItem
        disabled={!hiddenKinds.size}
        label={t("typeFilterShowAll")}
        onSelect={onShowAllKinds}
      />
    </>
  );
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
          icon={<Link2 />}
          checked={relationshipsVisible}
          disabled={!state.edges.length}
          label={t("relationshipsToggle")}
          onSelect={() => onRelationshipsVisibleChange(!relationshipsVisible)}
        />
      )}
      {filterInMenu && (
        <MenuSubmenu icon={<Funnel />} label={t("typeFilterMenu")}>
          {typeItems}
        </MenuSubmenu>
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
              {hiddenKinds.size
                ? t("nElementsOfTotal", { n: shownCount, total: totalCount })
                : t("nElements", { n: totalCount })}{" "}
              · {t("nRelationships", { n: state.edges.length })}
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
              {!filterInMenu && (
                <WorkspaceToolbarGroup label={t("typeFilterMenu")}>
                  <DropdownMenu
                    label={t("typeFilterMenu")}
                    renderTrigger={({ ref, ...triggerProps }) => (
                      <ToolbarButton
                        ref={ref}
                        {...triggerProps}
                        label={
                          hiddenKinds.size
                            ? t("typeFilterMenuActive", { n: hiddenKinds.size })
                            : t("typeFilterMenu")
                        }
                        collapseAt="medium"
                        icon={<Funnel />}
                        appearance={hiddenKinds.size ? "secondary" : "ghost"}
                      />
                    )}
                  >
                    {typeItems}
                  </DropdownMenu>
                </WorkspaceToolbarGroup>
              )}
              {!tiny && (
                <WorkspaceToolbarGroup label={t("relationshipsToggle")}>
                  <ToolbarButton
                    label={t("relationshipsToggle")}
                    collapseAt="medium"
                    icon={<Link2 />}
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
