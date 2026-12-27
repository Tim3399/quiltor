import { useMemo } from "react";
import { Button, ScrollArea, SidePanelBody } from "../../../design";
import { useI18n } from "../../../i18n";
import type { Workspace } from "../../../shared";
import { placeChronicle, placeJourney, stopDateDiff } from "../figures/presence";
import type { FigureNode, FigureState } from "../model";

export function PlaceHistory({
  place,
  state,
  onOpen,
}: {
  place: FigureNode;
  state: FigureState;
  onOpen: (target: { workspace: Workspace; id: string }) => void;
}) {
  const { t } = useI18n();
  const timeline = state.timeline ?? [];
  const presence = state.presence ?? [];
  const stays = useMemo(
    () => placeJourney(place.id, state.nodes, presence, timeline),
    [place.id, state.nodes, presence, timeline],
  );
  const chronicle = useMemo(
    () => placeChronicle(place.id, state.nodes, presence, timeline),
    [place.id, state.nodes, presence, timeline],
  );
  return (
    <ScrollArea
      as={SidePanelBody}
      axis="y"
      gutter="stable"
      overscroll="auto"
      scrollbar="thin"
      surface="panel"
      className="places-inspector-body"
    >
      <details className="places-manager-section" open>
        <summary>
          <div className="places-section-heading">
            <h2>{t("whoWasHere")}</h2>
            <p>{t("whoWasHereBody")}</p>
          </div>
        </summary>
        <div className="places-stay-table">
          {stays.map((stay) => {
            const figure = state.nodes.find((node) => node.id === stay.elementId);
            if (!figure) return null;
            const stayKey = [
              stay.elementId,
              stay.arrivedAt.momentId ?? "base",
              stay.leftAt?.momentId ?? "present",
            ].join(":");
            return (
              <div className="places-stay-row" key={stayKey}>
                <Button
                  appearance="ghost"
                  className="places-link places-stay-person"
                  onClick={() => onOpen({ workspace: "figures", id: figure.id })}
                >
                  {figure.name}
                </Button>
                <span className="places-stay-duration">
                  {stay.leftAt
                    ? stopDateDiff(stay.arrivedAt, stay.leftAt, timeline, t, state.timeSystem).label
                    : ""}
                </span>
                <div className="places-stay-range">
                  <span>
                    {stay.arrivedAt.momentId
                      ? timeline.find((moment) => moment.id === stay.arrivedAt.momentId)?.title
                      : t("initialState")}
                  </span>
                  <span className="places-stay-arrow" aria-hidden="true">
                    →
                  </span>
                  <span>
                    {stay.leftAt
                      ? stay.died
                        ? `† ${timeline.find((moment) => moment.id === stay.leftAt?.momentId)?.title ?? ""}`
                        : timeline.find((moment) => moment.id === stay.leftAt?.momentId)?.title
                      : t("stillHere")}
                  </span>
                </div>
              </div>
            );
          })}
          {!stays.length && <p className="places-section-empty">{t("noOneHereYet")}</p>}
        </div>
      </details>
      <details className="places-manager-section" open>
        <summary>
          <div className="places-section-heading">
            <h2>{t("chronicle")}</h2>
            <p>{t("chronicleBody")}</p>
          </div>
        </summary>
        <div className="places-chronicle-list">
          {chronicle.map((row) => {
            const moment = row.moment;
            return (
              <div className="places-chronicle-entry" key={row.index}>
                <strong>
                  {moment ? (
                    <Button
                      appearance="ghost"
                      className="places-link"
                      onClick={() => onOpen({ workspace: "timeline", id: moment.id })}
                    >
                      {moment.title}
                    </Button>
                  ) : (
                    t("initialState")
                  )}
                </strong>
                <span>
                  {row.occupants.length
                    ? row.occupants.map((node) => node.name).join(", ")
                    : t("nobodyHere")}
                </span>
                {!!row.arrived.length && (
                  <small>
                    {t("arrived")}: {row.arrived.map((node) => node.name).join(", ")}
                  </small>
                )}
                {!!row.left.length && (
                  <small>
                    {t("left")}: {row.left.map((node) => node.name).join(", ")}
                  </small>
                )}
              </div>
            );
          })}
          {!chronicle.length && <p className="places-section-empty">{t("noMovementYet")}</p>}
        </div>
      </details>
    </ScrollArea>
  );
}
