import { act, cleanup, render, screen } from "@testing-library/react";
import type { ComponentType } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import type { StoryboardNode } from "./model";
import { storyboardNodeTypes } from "./StoryboardNode";
import type { StoryboardFlowNodeData } from "./storyboardCanvasModel";

type Size = { x: number; y: number; width: number; height: number };
const resizer: {
  onResizeStart?: (event: unknown, size: Size) => void;
  onResizeEnd?: (event: unknown, size: Size) => void;
} = {};

vi.mock("@xyflow/react", () => ({
  Handle: () => null,
  NodeResizer: (props: typeof resizer) => {
    Object.assign(resizer, props);
    return null;
  },
  Position: { Left: "left", Right: "right" },
}));

afterEach(cleanup);

const CanvasNode = storyboardNodeTypes.storyboard as unknown as ComponentType<{
  id: string;
  data: StoryboardFlowNodeData;
  selected: boolean;
  height?: number;
}>;

const card: StoryboardNode = {
  id: "ada",
  boardId: "main",
  kind: "reference",
  x: 0,
  y: 0,
  width: 240,
  height: 210,
  label: "Ada",
  target: { kind: "entity", id: "ada" },
};

function renderCard(item: StoryboardNode, height?: number) {
  const onPatch = vi.fn();
  const data: StoryboardFlowNodeData = {
    item,
    cardKind: "reference",
    boardTitle: "Main",
    boardContext: "Main",
    onPatch,
    onNoteChange: vi.fn(),
    onOpenReference: vi.fn(),
    onOpenBoard: vi.fn(),
  };
  render(
    <I18nProvider>
      <CanvasNode id={item.id} data={data} selected height={height} />
    </I18nProvider>,
  );
  return onPatch;
}

const drag = (from: Size, to: Size) =>
  act(() => {
    resizer.onResizeStart?.(undefined, from);
    resizer.onResizeEnd?.(undefined, to);
  });

describe("resizing a card that grows with its note (T-373)", () => {
  const grown = { x: 0, y: 0, width: 240, height: 450 };

  it("keeps the stored floor when only the width is dragged", () => {
    const onPatch = renderCard(card, 450);
    drag(grown, { ...grown, width: 400 });
    expect(onPatch).toHaveBeenCalledWith("ada", { x: 0, y: 0, width: 400, height: 210 });
  });

  it("stores the height the author dragged", () => {
    const onPatch = renderCard(card, 450);
    drag(grown, { ...grown, height: 320 });
    expect(onPatch).toHaveBeenCalledWith("ada", { x: 0, y: 0, width: 240, height: 320 });
  });

  it("scales from the drawn height with the button", () => {
    const onPatch = renderCard(card, 450);
    act(() => screen.getByRole("button", { name: "Element skalieren" }).click());
    expect(onPatch).toHaveBeenCalledWith("ada", { width: 280, height: 480 });
  });

  it("does not take the focus from the note when the open button is pressed", () => {
    renderCard(card);
    const pressed = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    screen.getByRole("button", { name: "Original öffnen" }).dispatchEvent(pressed);
    expect(pressed.defaultPrevented).toBe(true);
  });
});
