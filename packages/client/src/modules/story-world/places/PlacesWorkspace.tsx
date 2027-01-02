import { ReactFlowProvider } from "@xyflow/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button, ConfirmDialog, DetailPanel, Toast, useMediaMatch } from "../../../design";
import { useI18n } from "../../../i18n";
import { cardFocusRef } from "../cardFocus";
import { applicationErrorMessage, quiltorClient, type StoredMapImage } from "../../../platform";
import { deleteConfirmProps, type Workspace } from "../../../shared";
import { useChangeAhead, useLatest } from "../../../shared/hooks/useLatest";
import { useWorkspaceKeydown } from "../../../shared/hooks/useWorkspaceKeydown";
import { prunePresence } from "../figures/presence";
import type { FigureNode, FigureState, MapScale } from "../model";
import { PlaceCanvas } from "./PlaceCanvas";
import { PlaceInspector } from "./PlaceInspector";
import type { MapBox } from "./PlaceMapNode";
import { PlaceMapToolbar } from "./PlaceMapToolbar";
import { PlaceToolbar } from "./PlaceToolbar";
import { DEFAULT_MAP_WIDTH, isExpandedMap, mapBoxPatch } from "./placeCanvasModel";
import { cropOf, cropPatch, type ImageCrop } from "./placeImageCrop";
import {
  hasLevelContents,
  hasMapSize,
  isPlace,
  levelTrail,
  placesOnLevel,
  scaleForLevel,
} from "./placeLevels";
import {
  formatDistance,
  formatScale,
  type ResizeGesture,
  rescaledScale,
  zoomRescaledScale,
} from "./placeMap";
import {
  type ActivePlaceMap,
  activePlaceMapForSelection,
  resolveActivePlaceMap,
} from "./placeMapChromeModel";
import { askForMapImage, preparedMapImageIssue, prepareMapImage } from "./placeMapUpload";
import { usePlaceCanvas } from "./usePlaceCanvas";
import { type CalibrationTarget, usePlaceMeasuring } from "./usePlaceMeasuring";
import "./PlacesWorkspace.css";

export type PlacesWorkspaceProps = {
  state: FigureState;
  onChange: (value: FigureState) => void;
  targetId?: string;
  targetRequestId?: number;
  onUndo?: () => void;
  onRedo?: () => void;
  canUndo?: boolean;
  canRedo?: boolean;
  onOpen: (target: { workspace: Workspace; id: string }) => void;
};

/** Mirrors StoryGraph.css, where the inspector column collapses at 820px. */
export const PLACE_COMPACT_MEDIA_QUERY = "(max-width: 820px)";

/** The frame a stored picture takes on the level, in flow units. */
const mapFrame = (stored: StoredMapImage) => ({
  mapWidth: DEFAULT_MAP_WIDTH,
  mapHeight: Math.max(1, Math.round((DEFAULT_MAP_WIDTH * stored.height) / stored.width)),
});

/** The world without a place: its relationships go with it, and who was there at which moment. */
function withoutPlace(state: FigureState, placeId: string): FigureState {
  const awayFrom = (end: { from?: string; to?: string }) =>
    end.from !== placeId && end.to !== placeId;
  const nodes = state.nodes.filter((node) => node.id !== placeId);
  return {
    ...state,
    nodes,
    edges: state.edges
      .filter(awayFrom)
      .map((edge) =>
        edge.versions ? { ...edge, versions: edge.versions.filter(awayFrom) } : edge,
      ),
    presence: prunePresence(state.presence ?? [], nodes, state.timeline ?? []),
  };
}

export function PlacesWorkspace(props: PlacesWorkspaceProps) {
  return (
    <ReactFlowProvider>
      <PlacesWorkspaceInner {...props} />
    </ReactFlowProvider>
  );
}

function PlacesWorkspaceInner({
  state,
  onChange,
  targetId,
  targetRequestId,
  onUndo,
  onRedo,
  canUndo = false,
  canRedo = false,
  onOpen,
}: PlacesWorkspaceProps) {
  const { locale, t } = useI18n();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  // Which level is open. The trail below is derived from the parent pointers
  // rather than remembered while descending, so arriving from a search result or
  // a backlink still shows where a place really sits.
  const [levelId, setLevelId] = useState<string | undefined>(undefined);
  const [activeMapState, setActiveMapState] = useState<ActivePlaceMap>();
  const [expandRequest, setExpandRequest] = useState<{ id: string; sequence: number }>();
  const [mapError, setMapError] = useState("");
  // Which map is having its picture adjusted. A mode rather than a gesture
  // the canvas has to guess at: inside it a drag moves the picture.
  const [adjustingId, setAdjustingId] = useState<string | undefined>(undefined);
  // A map distorted out of proportion, and the size it was left at: the hint stays only
  // while the map still has that size, so undo and redo take it away with the size.
  const [rescaleHint, setRescaleHint] = useState<{
    id: string;
    width: number;
    height: number;
  } | null>(null);
  const measure = usePlaceMeasuring();
  const { measuring, calibration, calibrating } = measure;
  const [deletePlace, setDeletePlace] = useState<FigureNode | null>(null);
  const [blockedDeletion, setBlockedDeletion] = useState<{
    name: string;
    childCount: number;
  } | null>(null);
  const compact = useMediaMatch(PLACE_COMPACT_MEDIA_QUERY);
  const latestStateRef = useLatest(state);
  const changeState = useChangeAhead(latestStateRef, onChange);

  const places = useMemo(() => placesOnLevel(state.nodes, levelId), [state.nodes, levelId]);
  // The places standing on this level's opened-out maps: the level draws them, so the toolbar
  // names them beside the level's own count -- "3 Orte · 59 auf Karten" (T-379).
  const placesOnMapsCount = useMemo(
    () =>
      places
        .filter(isExpandedMap)
        .reduce((count, map) => count + placesOnLevel(state.nodes, map.id).length, 0),
    [places, state.nodes],
  );
  const activeMap = resolveActivePlaceMap(state.nodes, levelId, activeMapState);
  // Clear invalid identities as state changes, so undo cannot resurrect a
  // stale activation when several maps later reappear on this level.
  const activeMapIdentity = !activeMap
    ? undefined
    : activeMapState && activeMapState.levelId === levelId && activeMapState.mapId === activeMap.id
      ? activeMapState
      : { levelId, mapId: activeMap.id };
  if (activeMapIdentity !== activeMapState) setActiveMapState(activeMapIdentity);
  // With nothing selected there is nothing to control; the column then belongs to the map.
  const trail = useMemo(() => levelTrail(state.nodes, levelId), [state.nodes, levelId]);
  const levelScale = useMemo(
    () => scaleForLevel(state.nodes, levelId, state.mapScale),
    [state.nodes, levelId, state.mapScale],
  );
  const goToLevel = useCallback(
    (nextLevelId: string | undefined) => {
      setLevelId(nextLevelId);
      setActiveMapState(undefined);
      setExpandRequest(undefined);
      setSelectedId(null);
      setRescaleHint(null);
      measure.leaveLevel();
    },
    [measure.leaveLevel],
  );
  const openLevel = useCallback((place: FigureNode) => goToLevel(place.id), [goToLevel]);
  // A level that vanished -- undone, or deleted with its contents -- would leave
  // the surface showing nothing and no way back. Fall out to the root instead.
  if (levelId && !state.nodes.some((node) => node.id === levelId && node.type === "ort")) {
    setLevelId(undefined);
    measure.cancelCalibration();
  }
  // Looked up across the world rather than in the level's own list: a place
  // standing on a laid-out map belongs to that map's level, but it is drawn
  // here, on the map, and clicking something that is drawn has to select it.
  const selected = selectedId
    ? (state.nodes.find((node) => node.id === selectedId && isPlace(node)) ?? null)
    : null;
  // Closing the panel gives the focus back to the card of the place that was selected.
  const lastCardId = useRef<string | null>(null);
  if (selected) lastCardId.current = selected.id;
  const returnFocusRef = useMemo(() => cardFocusRef(() => lastCardId.current), []);
  // A drawer over the canvas gives way while a stretch is measured on it.
  const placesInspectorOpen = !!places.length && !!selected && !(compact && measuring);
  const hintedMap = rescaleHint
    ? state.nodes.find((node) => node.id === rescaleHint.id)
    : undefined;
  const shownRescaleHint =
    rescaleHint &&
    hintedMap &&
    hintedMap.mapWidth === rescaleHint.width &&
    hintedMap.mapHeight === rescaleHint.height
      ? { id: hintedMap.id, name: hintedMap.name }
      : null;
  // Either state: a card still needs somewhere to be opened out from.
  const selectedMap = selected?.mapImageId ? selected : null;
  // Crop belongs to the active surface, including while a child is selected.
  if (adjustingId && adjustingId !== activeMap?.id) setAdjustingId(undefined);
  const selectPlace = useCallback(
    (id: string) => {
      measure.pick({ kind: "place", id });
      // The end of a stretch: whatever is selected stays so.
      if (calibrating) return;
      setSelectedId(id);
      setRescaleHint((hint) => (hint && hint.id !== id ? null : hint));
      const map = activePlaceMapForSelection(latestStateRef.current.nodes, levelId, id);
      if (map) setActiveMapState({ levelId, mapId: map.id });
    },
    [levelId, calibrating, measure.pick],
  );
  const startCalibration = (target: CalibrationTarget) => {
    setRescaleHint(null);
    measure.startCalibration(target);
  };
  const mapImageUrl = useCallback(
    (imageId: string) => quiltorClient.application.placeMaps.sourceUrl(imageId),
    [],
  );
  const patchPlace = useCallback(
    (placeId: string, patch: Partial<FigureNode>) =>
      changeState((current) => ({
        ...current,
        nodes: current.nodes.map((node) => (node.id === placeId ? { ...node, ...patch } : node)),
      })),
    [changeState],
  );
  const setPlaceDisplay = useCallback(
    (place: FigureNode, display: "card" | "pin") => patchPlace(place.id, { placeDisplay: display }),
    [patchPlace],
  );

  const collapseMap = useCallback(
    (place: FigureNode) => {
      patchPlace(place.id, { mapExpanded: false });
      setSelectedId(place.id);
      setExpandRequest(undefined);
    },
    [patchPlace],
  );
  const expandMap = useCallback(
    (place: FigureNode) => {
      patchPlace(place.id, { mapExpanded: true });
      setSelectedId(place.id);
      setActiveMapState({ levelId, mapId: place.id });
      setExpandRequest((current) => ({ id: place.id, sequence: (current?.sequence ?? 0) + 1 }));
    },
    [levelId, patchPlace],
  );
  const toggleMapLock = useCallback(
    (place: FigureNode) => patchPlace(place.id, { pinned: !place.pinned }),
    [patchPlace],
  );
  // Zooming the picture inside its frame changes how much ground the frame shows. Read
  // from the latest state: wheel ticks follow each other faster than renders.
  const cropMap = useCallback(
    (place: FigureNode, crop: ImageCrop) => {
      const current = latestStateRef.current.nodes.find((node) => node.id === place.id);
      const scale = current
        ? zoomRescaledScale(current.mapScale, cropOf(current).zoom, crop.zoom)
        : undefined;
      patchPlace(place.id, { ...cropPatch(crop), ...(scale ? { mapScale: scale } : {}) });
    },
    [patchPlace],
  );
  // Size and scale in one write, so one undo takes both back.
  const resizeMap = useCallback(
    (place: FigureNode, box: MapBox, gesture: ResizeGesture | null) => {
      const current = latestStateRef.current.nodes.find((node) => node.id === place.id);
      const { scale, distorted } = rescaledScale(current?.mapScale, gesture, box);
      patchPlace(place.id, { ...mapBoxPatch(box), ...(scale ? { mapScale: scale } : {}) });
      if (distorted) setRescaleHint({ id: place.id, width: box.width, height: box.height });
    },
    [patchPlace],
  );

  const canvas = usePlaceCanvas({
    state,
    places,
    levelId,
    measuring: measuring || calibrating,
    measureSelection: measure.selection,
    measurePoints: measure.points,
    measureMode: calibrating ? "calibrate" : "distances",
    onOpenLevel: openLevel,
    mapImageUrl,
    onExpandMap: expandMap,
    onPlaceDisplayChange: setPlaceDisplay,
    onResizeMap: resizeMap,
    onCropMap: cropMap,
    adjustingId,
    levelScale,
    expandRequest,
    onChange,
  });

  /**
   * A new map: a place that arrives opened out, with its picture already on it.
   *
   * It is the same kind of thing as a place -- collapsing turns it into a card
   * you can dive into -- which is why creating one adds a node rather than
   * hanging a picture on the level you happen to be standing on.
   */
  /**
   * Ask for a picture and put it away, or nothing if there was none to put.
   *
   * The dialog is the browser's, so a cancel is a normal outcome and says
   * nothing. A refused or failed upload is not: silence there reads as a button
   * that does nothing, which is the one thing it must not look like.
   */
  const pickStoredImage = useCallback(async (): Promise<StoredMapImage | null> => {
    const file = await askForMapImage();
    if (!file) return null;
    try {
      const prepared = await prepareMapImage(file);
      const issue = await preparedMapImageIssue(prepared);
      if (issue) {
        setMapError(
          t(issue === "too_large" ? "placeMapImageTooLarge" : "placeMapUnsupportedFormat"),
        );
        return null;
      }
      return await quiltorClient.application.placeMaps.store(prepared);
    } catch (error) {
      setMapError(applicationErrorMessage(error));
      return null;
    }
  }, [t]);

  /**
   * Give a place a picture, or swap the one it has.
   *
   * A place that had none stays a card: it gains the slice of map its card
   * wears and the button to open it out, but the level around it does not
   * suddenly rearrange itself around a sheet two thousand units wide. A place
   * that is already laid out keeps its frame's shape, following the new
   * picture, so what stands on it stays where it was put.
   */
  const chooseMapImage = useCallback(
    async (place: FigureNode) => {
      const stored = await pickStoredImage();
      if (!stored) return;
      patchPlace(place.id, { mapImageId: stored.id, ...mapFrame(stored) });
      setSelectedId(place.id);
    },
    [patchPlace, pickStoredImage],
  );

  /**
   * Take the picture away and leave the place standing.
   *
   * The level under a map is the grid it always was and works without one, so
   * everything inside stays inside. What goes with the picture is only what
   * described it: the frame it filled and the part of it a card was showing.
   */
  const removeMapImage = useCallback(
    (place: FigureNode) => {
      patchPlace(place.id, {
        mapImageId: undefined,
        mapExpanded: undefined,
        mapWidth: undefined,
        mapHeight: undefined,
        mapImageZoom: undefined,
        mapImageU: undefined,
        mapImageV: undefined,
      });
    },
    [patchPlace],
  );

  const addMap = useCallback(async () => {
    const stored = await pickStoredImage();
    if (!stored) return;
    // One write, not a create followed by a patch: the two read different copies
    // of the state, and the patch would land on one that has never heard of the
    // place just created -- dropping it again, which looks like nothing at all
    // happening.
    const created = canvas.addPlace({
      name: t("newMap"),
      mapImageId: stored.id,
      mapExpanded: true,
      // Locked on arrival: a map is the ground, and a drag across something
      // that fills the view reads as panning rather than as moving it.
      pinned: true,
      // The stored pixels set the shape; the surface is measured in flow units.
      ...mapFrame(stored),
    });
    setSelectedId(created.id);
    setActiveMapState({ levelId, mapId: created.id });
  }, [canvas, levelId, pickStoredImage, t]);

  const centerOnPlaceRef = useLatest(canvas.centerOnPlace);

  useEffect(() => {
    // The ID is an event identity: a newer request must replay selection even when its target is
    // textually identical to the previous request.
    void targetRequestId;
    if (!targetId) return;
    const item = latestStateRef.current.nodes.find(
      (node) => node.id === targetId && node.type === "ort",
    );
    if (!item) return;
    // The target may sit on another level; showing it means going there first.
    setLevelId(item.parentPlaceId);
    setActiveMapState(undefined);
    setExpandRequest(undefined);
    setSelectedId(targetId);
    centerOnPlaceRef.current(item);
  }, [targetId, targetRequestId]);
  // A handler at document level that consumes Escape finishes first through window
  // bubbling, regardless of when the crop was entered. Modal overlays never reach it.
  useWorkspaceKeydown(
    adjustingId
      ? (event) => {
          if (event.key !== "Escape" || event.defaultPrevented) return;
          setAdjustingId(undefined);
        }
      : null,
    { on: "window" },
  );
  const toggleAdjusting = (map: FigureNode) =>
    setAdjustingId((current) => (current === map.id ? undefined : map.id));
  const patchSelected = (patch: Partial<FigureNode>) => {
    if (selected) patchPlace(selected.id, patch);
  };
  /** A scale with a new part; one that has none yet starts at one of the default unit. */
  const rescaled = (scale: MapScale | undefined, patch: Partial<MapScale>): MapScale => ({
    unitsPer100px: 1,
    unitLabel: t("unitsDefault"),
    ...scale,
    ...patch,
  });
  const patchScale = (patch: Partial<MapScale>) =>
    changeState((current) => ({ ...current, mapScale: rescaled(current.mapScale, patch) }));
  // The unit the stretch's length is typed in: whatever the target already reads in.
  const calibrationUnit = (target: CalibrationTarget) => {
    const scale =
      target.kind === "map"
        ? state.nodes.find((node) => node.id === target.id)?.mapScale
        : levelScale;
    return scale?.unitLabel ?? t("unitsDefault");
  };
  // The same target as the editor the stretch was started from, in one step.
  const applyCalibration = (target: CalibrationTarget, scale: MapScale) => {
    if (target.kind === "map") patchPlace(target.id, { mapScale: scale });
    else patchScale(scale);
  };
  const blockDeletionWithContents = (place: FigureNode): boolean => {
    const current = latestStateRef.current;
    const childCount = placesOnLevel(current.nodes, place.id).length;
    if (!childCount) return false;
    const currentPlace = current.nodes.find((node) => node.id === place.id);
    setDeletePlace(null);
    setBlockedDeletion({ name: currentPlace?.name ?? place.name, childCount });
    return true;
  };
  const blockedReason = (place: FigureNode) => {
    const childCount = placesOnLevel(state.nodes, place.id).length;
    if (!childCount) return undefined;
    return t(childCount === 1 ? "deletePlaceBlockedOneChild" : "deletePlaceBlockedManyChildren", {
      n: childCount,
    });
  };
  const requestPlaceDeletion = (place: FigureNode | null) => {
    if (!place) return;
    if (blockDeletionWithContents(place)) return;
    setBlockedDeletion(null);
    setDeletePlace(place);
  };
  const removePlace = () => {
    if (!deletePlace || blockDeletionWithContents(deletePlace)) return;
    changeState((current) => withoutPlace(current, deletePlace.id));
    setSelectedId(null);
    setDeletePlace(null);
  };

  return (
    <section className="places-workspace" aria-label={t("placesLabel")}>
      <PlaceToolbar
        placesCount={places.length}
        placesOnMapsCount={placesOnMapsCount}
        selected={selected}
        measuring={measuring}
        canUndo={canUndo}
        canRedo={canRedo}
        onAdd={() => setSelectedId(canvas.addPlace().id)}
        onAddMap={addMap}
        snapToGrid={canvas.snapToGrid}
        onSnapToGridChange={canvas.setSnapToGrid}
        picturesVisible={canvas.picturesVisible}
        onPicturesVisibleChange={canvas.setPicturesVisible}
        boundToGround={canvas.boundToGround}
        onBoundToGroundChange={canvas.setBoundToGround}
        hasGround={canvas.hasGround}
        onMeasuringToggle={measure.toggle}
        onUndo={onUndo}
        onRedo={onRedo}
        onDuplicate={() => {
          if (selected) setSelectedId(canvas.duplicatePlace(selected).id);
        }}
      />
      <div
        className={`figure-layout${places.length ? "" : " places-layout-empty"}${
          placesInspectorOpen ? "" : " layout-without-inspector"
        }`}
      >
        {mapError && (
          <Toast
            className="story-world-toast"
            tone="danger"
            title={mapError}
            dismissLabel={t("closeMessage")}
            onDismiss={() => setMapError("")}
          />
        )}
        {shownRescaleHint && (
          <Toast
            className="story-world-toast"
            tone="info"
            title={t("rescaleHintTitle")}
            dismissLabel={t("closeMessage")}
            onDismiss={() => setRescaleHint(null)}
            action={
              <Button
                size="compact"
                appearance="secondary"
                onClick={() => startCalibration({ kind: "map", id: shownRescaleHint.id })}
              >
                {t("rescaleHintAction")}
              </Button>
            }
          >
            {t("rescaleHintBody", { name: shownRescaleHint.name })}
          </Toast>
        )}
        {blockedDeletion && (
          <Toast
            className="story-world-toast"
            tone="warning"
            title={t("deletePlaceBlockedTitle", { name: blockedDeletion.name })}
            dismissLabel={t("closeMessage")}
            onDismiss={() => setBlockedDeletion(null)}
          >
            {t(
              blockedDeletion.childCount === 1
                ? "deletePlaceBlockedOneChild"
                : "deletePlaceBlockedManyChildren",
              { n: blockedDeletion.childCount },
            )}
          </Toast>
        )}
        <PlaceCanvas
          controller={canvas}
          mapChrome={
            activeMap
              ? {
                  map: activeMap,
                  crop: cropOf(activeMap),
                  adjusting: adjustingId === activeMap.id,
                  levelLabel: trail.at(-1)?.name ?? t("placeRootLevel"),
                  placeCount: state.nodes.filter(
                    (node) => isPlace(node) && node.parentPlaceId === activeMap.id,
                  ).length,
                  gridVisible: canvas.snapToGrid,
                  onToggleAdjusting: () => toggleAdjusting(activeMap),
                  onCrop: (next) => cropMap(activeMap, next),
                  onToggleLock: () => toggleMapLock(activeMap),
                  onCollapse: () => collapseMap(activeMap),
                  onEnter: () => openLevel(activeMap),
                  scale: activeMap.mapScale,
                  onCalibrate: () => startCalibration({ kind: "map", id: activeMap.id }),
                  onScale: (patch) => {
                    setRescaleHint((hint) => (hint?.id === activeMap.id ? null : hint));
                    patchPlace(activeMap.id, { mapScale: rescaled(activeMap.mapScale, patch) });
                  },
                }
              : undefined
          }
          mapTools={
            selectedMap && !isExpandedMap(selectedMap) ? (
              <PlaceMapToolbar
                map={selectedMap}
                crop={cropOf(selectedMap)}
                expanded={isExpandedMap(selectedMap)}
                adjusting={adjustingId === selectedMap.id}
                measured={formatDistance(
                  selectedMap.mapWidth ?? DEFAULT_MAP_WIDTH,
                  t,
                  selectedMap.mapScale ?? levelScale,
                  locale,
                )}
                onToggleAdjusting={() => toggleAdjusting(selectedMap)}
                onCrop={(next) => cropMap(selectedMap, next)}
                onToggleLock={() => toggleMapLock(selectedMap)}
                onCollapse={() => collapseMap(selectedMap)}
                onExpand={hasMapSize(selectedMap) ? () => expandMap(selectedMap) : undefined}
                onEnter={() => openLevel(selectedMap)}
                scale={selectedMap.mapScale}
                onScale={(patch) =>
                  patchPlace(selectedMap.id, { mapScale: rescaled(selectedMap.mapScale, patch) })
                }
              />
            ) : null
          }
          placesCount={places.length}
          measuring={measuring}
          measureSelection={measure.selection}
          scale={levelScale}
          trail={trail}
          trailScale={formatScale(levelScale, t, locale)}
          onGoToLevel={goToLevel}
          onSelectPlace={selectPlace}
          onEnterPlace={(id) => {
            const place = latestStateRef.current.nodes.find((node) => node.id === id);
            if (place) openLevel(place);
          }}
          onClearSelection={() => setSelectedId(null)}
          onMeasurePoint={
            calibrating || measuring
              ? (point) => measure.pick({ kind: "point", ...point })
              : undefined
          }
          onCalibrateLevel={() => startCalibration({ kind: "level" })}
          calibration={
            calibration
              ? {
                  ends: calibration.ends.length,
                  flowLength: calibration.ends.length === 2 ? canvas.targetedLength : undefined,
                  defaultUnit: calibrationUnit(calibration.target),
                  onStart: measure.restartCalibration,
                  onPreview: measure.previewCalibration,
                  onEnd: measure.pick,
                  onApply: (scale) => {
                    applyCalibration(calibration.target, scale);
                    measure.finishCalibration();
                  },
                  onCancel: measure.cancelCalibration,
                }
              : undefined
          }
          onStopMeasuring={measure.stop}
          onScale={patchScale}
        />
        <DetailPanel
          className="places-inspector"
          label={t("placesInspectorLabel")}
          open={placesInspectorOpen}
          compact={compact}
          eyebrow={selected?.mapImageId ? t("mapKind") : t("place")}
          title={selected?.name}
          closeLabel={t("closeSelection")}
          returnFocusRef={returnFocusRef}
          onClose={() => setSelectedId(null)}
        >
          {selected && (
            <PlaceInspector
              selected={selected}
              state={state}
              onPatch={patchSelected}
              onOpen={onOpen}
              mapImageUrl={mapImageUrl}
              onChooseMapImage={chooseMapImage}
              onRemoveMapImage={removeMapImage}
              onPlaceDisplayChange={setPlaceDisplay}
              onDelete={requestPlaceDeletion}
              deleteBlockedReason={blockedReason(selected)}
              // Where the panel lies over the canvas the card's commands come here.
              onOpenLevel={compact ? openLevel : undefined}
              levelFilled={hasLevelContents(state.nodes, selected.id)}
              onExpandMap={compact ? expandMap : undefined}
            />
          )}
        </DetailPanel>
      </div>
      {deletePlace && (
        <ConfirmDialog
          {...deleteConfirmProps(
            t,
            t("deletePlace"),
            t("deletePlaceDescription", { name: deletePlace.name }),
          )}
          onClose={() => setDeletePlace(null)}
          onConfirm={removePlace}
        />
      )}
    </section>
  );
}
