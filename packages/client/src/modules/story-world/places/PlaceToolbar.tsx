import {
  Copy,
  Grid3X3,
  Image,
  ImagePlus,
  MapPinPlus,
  MoreHorizontal,
  Ruler,
  Trash2,
} from "lucide-react";
import {
  DropdownMenu,
  MenuItem,
  MenuSeparator,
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
import type { FigureNode } from "../model";

export function PlaceToolbar({
  placesCount,
  placesOnMapsCount = 0,
  selected,
  measuring,
  canUndo,
  canRedo,
  onAdd,
  onAddMap,
  onMeasuringToggle,
  snapToGrid,
  onSnapToGridChange,
  picturesVisible,
  onPicturesVisibleChange,
  boundToGround,
  onBoundToGroundChange,
  hasGround,
  onUndo,
  onRedo,
  onDuplicate,
  onDelete,
}: {
  placesCount: number;
  /** Places standing on the level's opened-out maps; named beside the count when there are any. */
  placesOnMapsCount?: number;
  selected: FigureNode | null;
  measuring: boolean;
  canUndo: boolean;
  canRedo: boolean;
  onAdd: () => void;
  onAddMap: () => void;
  onMeasuringToggle: () => void;
  snapToGrid: boolean;
  onSnapToGridChange: (snap: boolean) => void;
  picturesVisible: boolean;
  onPicturesVisibleChange: (visible: boolean) => void;
  boundToGround: boolean;
  onBoundToGroundChange: (bound: boolean) => void;
  hasGround: boolean;
  onUndo?: () => void;
  onRedo?: () => void;
  onDuplicate: () => void;
  onDelete: () => void;
}) {
  const { t } = useI18n();
  // Seven touch buttons need about 366 px here; below 381 px "Neue Karte" waits in the menu so
  // that undo and redo stay in the row (T-258).
  const mapInMenu = useMediaMatch("(max-width: 380px)");
  return (
    <WorkspaceToolbar className="places-toolbar" label={t("places")}>
      <WorkspaceToolbarTitle
        title={t("places")}
        detail={[
          placesCount === 1 ? t("placeMapOnePlace") : t("placeMapPlaceCount", { n: placesCount }),
          ...(placesOnMapsCount > 0
            ? [
                placesOnMapsCount === 1
                  ? t("placeMapOneOnMaps")
                  : t("placeMapOnMapsCount", { n: placesOnMapsCount }),
              ]
            : []),
        ].join(" · ")}
      />
      <WorkspaceToolbarActions
        create={
          <>
            <WorkspaceToolbarGroup label={t("newPlace")}>
              {/* Both actions create; the addon on the plus says what. */}
              <WorkspaceToolbarCreateButton
                label={t("newPlace")}
                icon={<MapPinPlus />}
                onClick={onAdd}
              />
            </WorkspaceToolbarGroup>
            {!mapInMenu && (
              <WorkspaceToolbarGroup label={t("newMap")}>
                <ToolbarButton label={t("newMap")} icon={<ImagePlus />} onClick={onAddMap} />
              </WorkspaceToolbarGroup>
            )}
          </>
        }
        view={
          <>
            <WorkspaceToolbarGroup label={t("measureDistance")}>
              <ToolbarButton
                label={t("measureDistance")}
                collapseAt="medium"
                appearance="ghost"
                icon={<Ruler />}
                aria-pressed={measuring}
                onClick={onMeasuringToggle}
              />
            </WorkspaceToolbarGroup>
            <WorkspaceToolbarGroup label={t("mapPicturesToggle")}>
              <ToolbarButton
                label={t("mapPicturesToggle")}
                collapseAt="medium"
                appearance="ghost"
                icon={<Image />}
                aria-pressed={picturesVisible}
                onClick={() => onPicturesVisibleChange(!picturesVisible)}
              />
            </WorkspaceToolbarGroup>
          </>
        }
        history={
          <WorkspaceToolbarGroup label={t("placesHistoryLabel")}>
            <UndoRedoControls
              label={t("placesHistoryLabel")}
              undoLabel={t("undoPlaces")}
              redoLabel={t("redoPlaces")}
              canUndo={canUndo}
              canRedo={canRedo}
              onUndo={() => onUndo?.()}
              onRedo={() => onRedo?.()}
            />
          </WorkspaceToolbarGroup>
        }
        actions={
          <WorkspaceToolbarGroup label={t("toolbarMoreActions")}>
            <DropdownMenu
              label={t("toolbarMoreActions")}
              renderTrigger={({ ref, ...triggerProps }) => (
                <ToolbarButton
                  {...triggerProps}
                  ref={ref}
                  label={t("toolbarMoreActions")}
                  icon={<MoreHorizontal />}
                  labelMode="hidden"
                  appearance="ghost"
                  size="regular"
                />
              )}
            >
              {mapInMenu && (
                <MenuItem icon={<ImagePlus />} label={t("newMap")} onSelect={onAddMap} />
              )}
              <MenuItem
                icon={<Grid3X3 />}
                checked={snapToGrid}
                label={t("gridToggle")}
                onSelect={() => onSnapToGridChange(!snapToGrid)}
              />
              <MenuItem
                disabled={!hasGround}
                checked={boundToGround}
                label={t("limitViewToMap")}
                onSelect={() => onBoundToGroundChange(!boundToGround)}
              />
              <MenuSeparator />
              <MenuItem
                icon={<Copy />}
                label={t("duplicatePlace")}
                disabled={!selected}
                onSelect={onDuplicate}
              />
              <MenuItem
                icon={<Trash2 />}
                label={t("deletePlace")}
                tone="danger"
                disabled={!selected}
                onSelect={onDelete}
              />
            </DropdownMenu>
          </WorkspaceToolbarGroup>
        }
      />
    </WorkspaceToolbar>
  );
}
