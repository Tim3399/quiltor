import { describe, expect, it } from "vitest";
import type { FigureNode, FigureState } from "../model";
import {
  cardPositionAtPointer,
  dragClientPoint,
  placeDropFrame,
  placesAfterDrop,
} from "./placeDragModel";

describe("place drag pointer geometry", () => {
  it("uses the pointer as the centre for every measured card size", () => {
    expect(cardPositionAtPointer({ x: 480, y: 270 }, { width: 200, height: 96 })).toEqual({
      x: 380,
      y: 222,
    });
    expect(cardPositionAtPointer({ x: 480, y: 270 }, { width: 32, height: 32 })).toEqual({
      x: 464,
      y: 254,
    });
  });

  it("reads an active touch and the changed touch left by touchend", () => {
    const active = {
      touches: [{ clientX: 31, clientY: 47 }],
      changedTouches: [{ clientX: 90, clientY: 110 }],
    } as unknown as TouchEvent;
    const ended = {
      touches: [],
      changedTouches: [{ clientX: 90, clientY: 110 }],
    } as unknown as TouchEvent;

    expect(dragClientPoint(active)).toEqual({ x: 31, y: 47 });
    expect(dragClientPoint(ended)).toEqual({ x: 90, y: 110 });
  });

  it("drops a persistent pin on the exact pointer without a card footprint", () => {
    expect(
      placeDropFrame({
        pointer: { x: 523.5, y: 281.25 },
        position: { x: 400, y: 200 },
        size: { width: 312, height: 116 },
        anchored: true,
        pin: true,
      }),
    ).toEqual({ position: { x: 523.5, y: 281.25 } });
  });

  it("keeps the existing centred-card drop geometry", () => {
    expect(
      placeDropFrame({
        pointer: { x: 480, y: 270 },
        position: { x: 400, y: 200 },
        size: { width: 200, height: 96 },
        anchored: false,
        pin: false,
      }),
    ).toEqual({ position: { x: 380, y: 222 }, size: { width: 200, height: 96 } });
  });
});

describe("a drop on a level that is a picture itself", () => {
  const ground = { x: 0, y: 0, width: 1000, height: 500 };
  const card: FigureNode = {
    id: "hafen",
    name: "Hafen",
    type: "ort",
    x: 0,
    y: 0,
    parentPlaceId: "bucht",
    mapU: 0.1,
    mapV: 0.1,
  };
  const state: FigureState = { nodes: [card], edges: [] };
  const onPicture = {
    levelId: "bucht",
    levelGround: ground,
    openMapIds: new Set<string>(),
    grid: 0,
  };
  const measured = { width: 200, height: 100 };

  it("reads the position of a card without a pointer as its centre, not its corner", () => {
    // Let go by an arrow key: the card is drawn around its anchor, so that is what is reported.
    const next = placesAfterDrop(
      state,
      { id: "hafen", position: { x: 500, y: 250 }, measured },
      onPicture,
    );
    expect(next.nodes[0]).toEqual({ ...card, mapU: 0.5, mapV: 0.5 });
  });

  it("hands the same state back where the card has not moved", () => {
    expect(
      placesAfterDrop(state, { id: "hafen", position: { x: 100, y: 50 }, measured }, onPicture),
    ).toBe(state);
  });
});
