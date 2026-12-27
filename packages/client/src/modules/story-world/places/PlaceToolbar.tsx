import {
  Copy,
  Grid3X3,
  Image,
  ImageOff,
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
  // Seven touch buttons need about 366 px here; below 381 px the measuring toggle waits in the
  // view menu so that undo and redo stay in the row (T-258).
  const measureInMenu = useMediaMatch("(max-width: 380px)");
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
            <WorkspaceToolbarGroup label={t("newMap")}>
              <ToolbarButton label={t("newMap")} icon={<ImagePlus />} onClick={onAddMap} />
            </WorkspaceToolbarGroup>
          </>
        }
        view={
          <>
            {!measureInMenu && (
              <WorkspaceToolbarGroup label={t("measureDistance")}>
                <ToolbarButton
                  label={t("measureDistance")}
                  appearance="ghost"
                  icon={<Ruler />}
                  aria-pressed={measuring}
                  onClick={onMeasuringToggle}
                />
              </WorkspaceToolbarGroup>
            )}
            <WorkspaceToolbarGroup label={t("placeViewMenu")}>
              <DropdownMenu
                label={t("placeViewMenu")}
                renderTrigger={({ ref, ...triggerProps }) => (
                  <ToolbarButton
                    ref={ref}
                    {...triggerProps}
                    label={t("placeViewMenu")}
                    icon={<Grid3X3 />}
                  />
                )}
              >
                <MenuItem
                  icon={<Grid3X3 />}
                  label={snapToGrid ? t("hideGrid") : t("showGrid")}
                  onSelect={() => onSnapToGridChange(!snapToGrid)}
                />
                <MenuItem
                  icon={picturesVisible ? <ImageOff /> : <Image />}
                  label={picturesVisible ? t("hideMapPictures") : t("showMapPictures")}
                  onSelect={() => onPicturesVisibleChange(!picturesVisible)}
                />
                {measureInMenu && (
                  <MenuItem
                    icon={<Ruler />}
                    checked={measuring}
                    label={t("measureDistance")}
                    onSelect={onMeasuringToggle}
                  />
                )}
                <MenuItem
                  disabled={!hasGround}
                  checked={boundToGround}
                  label={t("limitViewToMap")}
                  onSelect={() => onBoundToGroundChange(!boundToGround)}
                />
              </DropdownMenu>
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
          <WorkspaceToolbarGroup label={t("placeActions")}>
            <DropdownMenu
              label={t("placeActions")}
              renderTrigger={({ ref, ...triggerProps }) => (
                <ToolbarButton
                  {...triggerProps}
                  ref={ref}
                  label={t("placeActions")}
                  icon={<MoreHorizontal />}
                  labelMode="hidden"
                  appearance="ghost"
                  size="regular"
                  disabled={!selected}
                />
              )}
            >
              <MenuItem icon={<Copy />} label={t("duplicatePlace")} onSelect={onDuplicate} />
              <MenuSeparator />
              <MenuItem
                icon={<Trash2 />}
                label={t("deletePlace")}
                tone="danger"
                onSelect={onDelete}
              />
            </DropdownMenu>
          </WorkspaceToolbarGroup>
        }
      />
    </WorkspaceToolbar>
  );
}
