import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { useRef, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ManuscriptEditorHandle } from "./ManuscriptEditor";
import type { Chapter } from "./model";
import { useManuscriptSearch } from "./useManuscriptSearch";

afterEach(cleanup);

const chapters: Chapter[] = [
  { id: "first", title: "Erstes Kapitel", body: "", note: "" },
  { id: "second", title: "Zweites Kapitel", body: "", note: "" },
];

function SearchHarness({ targetRequestId }: { targetRequestId: number }) {
  const [currentId, setCurrentId] = useState("first");
  const editor = useRef<ManuscriptEditorHandle | null>(null);
  const current = chapters.find((chapter) => chapter.id === currentId);
  useManuscriptSearch({
    chapters,
    current,
    targetId: "first",
    targetRequestId,
    editor,
    onCurrentId: setCurrentId,
  });
  return (
    <div>
      <output aria-label="Aktuelles Kapitel">{currentId}</output>
      <button type="button" onClick={() => setCurrentId("second")}>
        Zweites Kapitel intern auswählen
      </button>
    </div>
  );
}

describe("useManuscriptSearch navigation", () => {
  it("reselects a repeated chapter target after an internal selection", () => {
    const view = render(<SearchHarness targetRequestId={1} />);
    fireEvent.click(screen.getByRole("button", { name: "Zweites Kapitel intern auswählen" }));
    expect(screen.getByLabelText("Aktuelles Kapitel")).toHaveTextContent("second");

    view.rerender(<SearchHarness targetRequestId={2} />);
    expect(screen.getByLabelText("Aktuelles Kapitel")).toHaveTextContent("first");
  });
});

describe("useManuscriptSearch editing", () => {
  const reveal = vi.fn();
  const editor = { current: { reveal } as unknown as ManuscriptEditorHandle };
  const base: Chapter[] = [
    { id: "first", title: "Erstes Kapitel", body: "Hafen und Hafen und Hafen", note: "" },
  ];

  function setup() {
    let chaptersNow = base;
    const hook = renderHook(() =>
      useManuscriptSearch({
        chapters: chaptersNow,
        current: chaptersNow[0],
        editor,
        onCurrentId: vi.fn(),
        targetId: "first",
        targetRequestId: 1,
        textSearch: { query: "Hafen", from: 10, to: 15 },
      }),
    );
    return {
      ...hook,
      edit(body: string) {
        chaptersNow = [{ ...base[0], body }];
        hook.rerender();
      },
    };
  }

  async function frame() {
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
    });
  }

  it("neither moves the active hit nor the view when the hit is deleted", async () => {
    const view = setup();
    await frame();
    expect(view.result.current.activeMatch).toMatchObject({ from: 10, to: 15 });
    reveal.mockClear();

    view.edit("Hafen und  und Hafen");
    await frame();

    expect(view.result.current.activeMatch).toBeNull();
    expect(reveal).not.toHaveBeenCalled();
  });

  it("does not scroll back to the hit while the author types elsewhere", async () => {
    const view = setup();
    await frame();
    reveal.mockClear();

    view.edit("Hafen und Hafen und Hafen!");
    await frame();

    expect(view.result.current.activeMatch).toMatchObject({ from: 10, to: 15 });
    expect(reveal).not.toHaveBeenCalled();
  });

  it("continues with the next hit on Next after the active one was deleted", async () => {
    const view = setup();
    await frame();
    view.edit("Hafen und  und Hafen");
    reveal.mockClear();
    act(() => view.result.current.navigate(1));
    await frame();

    expect(view.result.current.activeMatch).toMatchObject({ from: 15, to: 20 });
    expect(reveal).toHaveBeenLastCalledWith(15, 20);
  });
});

describe("useManuscriptSearch results", () => {
  const harbour: Chapter[] = [
    { id: "first", title: "Erstes Kapitel", body: "Hafen und Hafen und Hafen", note: "" },
    { id: "second", title: "Zweites Kapitel", body: "Nichts", note: "" },
  ];
  const noEditor = { current: null };

  it("takes a requested text search as query and active match, and opens its chapter", () => {
    const onCurrentId = vi.fn();
    const { result } = renderHook(() =>
      useManuscriptSearch({
        chapters: harbour,
        current: harbour[1],
        targetId: "first",
        targetRequestId: 1,
        textSearch: { query: " Hafen ", from: 10, to: 15 },
        editor: noEditor,
        onCurrentId,
      }),
    );

    expect(result.current.query).toBe("Hafen");
    expect(result.current.activeIndex).toBe(1);
    expect(onCurrentId).toHaveBeenCalledWith("first");
  });

  it("opens the chapter again for a new text search on the same target", () => {
    const onCurrentId = vi.fn();
    let search = { query: "Hafen", from: 0, to: 5 };
    const { result, rerender } = renderHook(() =>
      useManuscriptSearch({
        chapters: harbour,
        current: harbour[0],
        targetId: "first",
        targetRequestId: 1,
        textSearch: search,
        editor: noEditor,
        onCurrentId,
      }),
    );
    onCurrentId.mockClear();

    search = { query: "Hafen", from: 10, to: 15 };
    rerender();

    expect(result.current.activeIndex).toBe(1);
    expect(onCurrentId).toHaveBeenCalledWith("first");
  });

  it("keeps the active match inside the results when they shrink", () => {
    const stableSearch = { query: "Hafen", from: 0, to: 5 };
    let chaptersNow = harbour;
    const { result, rerender } = renderHook(() =>
      useManuscriptSearch({
        chapters: chaptersNow,
        current: chaptersNow[0],
        editor: noEditor,
        onCurrentId: vi.fn(),
        targetId: "first",
        targetRequestId: 1,
        textSearch: stableSearch,
      }),
    );
    act(() => result.current.navigate(1));
    act(() => result.current.navigate(1));
    expect(result.current.activeIndex).toBe(2);

    chaptersNow = [{ ...harbour[0], body: "Hafen" }, harbour[1]];
    rerender();

    expect(result.current.matches).toHaveLength(1);
    expect(result.current.activeIndex).toBe(0);
  });
});

describe("useManuscriptSearch navigation after an edit above the active hit", () => {
  const noEditor = { current: null };
  const opening = "Hafen und Hafen und Hafen";

  function setup(bodies: string[], request: { from: number; to: number }, chapterId = "c0") {
    let chaptersNow: Chapter[] = bodies.map((body, index) => ({
      id: `c${index}`,
      title: `Kapitel ${index}`,
      body,
      note: "",
    }));
    const onCurrentId = vi.fn();
    const search = { query: "Hafen", ...request };
    const hook = renderHook(() =>
      useManuscriptSearch({
        chapters: chaptersNow,
        current: chaptersNow[0],
        editor: noEditor,
        onCurrentId,
        targetId: chapterId,
        targetRequestId: 1,
        textSearch: search,
      }),
    );
    return {
      ...hook,
      drop(chapterId: string) {
        chaptersNow = chaptersNow.filter((chapter) => chapter.id !== chapterId);
        hook.rerender();
      },
      edit(...next: string[]) {
        chaptersNow = chaptersNow.map((chapter, index) => ({
          ...chapter,
          body: next[index] ?? chapter.body,
        }));
        hook.rerender();
      },
    };
  }

  const at = (view: ReturnType<typeof setup>) => {
    const { activeMatch } = view.result.current;
    return activeMatch ? [activeMatch.chapterId, activeMatch.from] : null;
  };

  it("moves on to the next hit after text was inserted above", () => {
    const view = setup([opening], { from: 10, to: 15 });
    view.edit(`Vorwort. ${opening}`);
    expect(at(view)).toBeNull();
    act(() => view.result.current.navigate(1));
    expect(at(view)).toEqual(["c0", 29]);
  });

  it("moves on to the next hit after text containing a hit was inserted above", () => {
    const view = setup([opening], { from: 10, to: 15 });
    view.edit(`Im Hafen. ${opening}`);
    act(() => view.result.current.navigate(1));
    expect(at(view)).toEqual(["c0", 30]);
  });

  it("moves on to the next hit after text was deleted above", () => {
    const view = setup([`Der ${opening}`], { from: 14, to: 19 });
    view.edit(opening);
    act(() => view.result.current.navigate(1));
    expect(at(view)).toEqual(["c0", 20]);
  });

  it("moves on to the next hit after the hit itself was changed", () => {
    const view = setup([opening], { from: 10, to: 15 });
    view.edit("Hafen und Hafn und Hafen");
    act(() => view.result.current.navigate(1));
    expect(at(view)).toEqual(["c0", 19]);
  });

  it("moves on to the next hit after the hit was changed and a hit typed above", () => {
    const view = setup([opening], { from: 10, to: 15 });
    view.edit("Im Hafen. Hafen und Hafn und Hafen");
    act(() => view.result.current.navigate(1));
    expect(at(view)).toEqual(["c0", 29]);
  });

  const five = "Hafen und Hafen und Hafen und Hafen und Hafen";

  it("follows the hit through an edit above and a later one below it, going forward", () => {
    const view = setup([five], { from: 10, to: 15 });
    view.edit(`Vorwort. ${five}`);
    view.edit(`Vorwort. Hafen und Hafen und Hafen und Hafen! und Hafen`);
    act(() => view.result.current.navigate(1));
    expect(at(view)).toEqual(["c0", 29]);
  });

  it("follows the hit through an edit above and a later one below it, going back", () => {
    const view = setup([five], { from: 10, to: 15 });
    view.edit(`Vorwort. ${five}`);
    view.edit(`Vorwort. Hafen und Hafen und Hafen und Hafen! und Hafen`);
    act(() => view.result.current.navigate(-1));
    expect(at(view)).toEqual(["c0", 9]);
  });

  it("takes the first hit on Next when none was active and hits appear", () => {
    const view = setup(["Nichts"], { from: 0, to: 5 });
    view.edit(opening);
    act(() => view.result.current.navigate(1));
    expect(at(view)).toEqual(["c0", 0]);
  });

  it("takes the last hit on Previous when none was active and hits appear", () => {
    const view = setup(["Nichts"], { from: 0, to: 5 });
    view.edit(opening);
    act(() => view.result.current.navigate(-1));
    expect(at(view)).toEqual(["c0", 20]);
  });

  it("keeps the active slot on Next when the anchor's chapter is gone", () => {
    const view = setup([opening, "Hafen"], { from: 0, to: 5 }, "c1");
    view.drop("c1");
    act(() => view.result.current.navigate(1));
    expect(at(view)).toEqual(["c0", 20]);
  });

  it("goes to the slot before on Previous when the anchor's chapter is gone", () => {
    const view = setup([opening, "Hafen"], { from: 0, to: 5 }, "c1");
    view.drop("c1");
    act(() => view.result.current.navigate(-1));
    expect(at(view)).toEqual(["c0", 10]);
  });

  it("moves on to the next hit when a hit in another chapter moved", () => {
    const view = setup([opening, "Der Hafen"], { from: 4, to: 9 }, "c1");
    view.edit(opening, "Ganz am Anfang. Der Hafen");
    act(() => view.result.current.navigate(1));
    expect(at(view)).toEqual(["c0", 0]);
  });

  it("goes back to the previous hit after text was inserted above", () => {
    const view = setup([opening], { from: 10, to: 15 });
    view.edit(`Vorwort. ${opening}`);
    act(() => view.result.current.navigate(-1));
    expect(at(view)).toEqual(["c0", 9]);
  });

  it("goes back to the previous hit after the hit itself was changed", () => {
    const view = setup([opening], { from: 10, to: 15 });
    view.edit("Hafen und Hafn und Hafen");
    act(() => view.result.current.navigate(-1));
    expect(at(view)).toEqual(["c0", 0]);
  });

  it("wraps from the last hit to the first after an edit above", () => {
    const view = setup([opening], { from: 20, to: 25 });
    view.edit(`Vorwort. ${opening}`);
    act(() => view.result.current.navigate(1));
    expect(at(view)).toEqual(["c0", 9]);
  });

  it("wraps from the first hit to the last after an edit above", () => {
    const view = setup([opening], { from: 0, to: 5 });
    view.edit(`Vorwort. ${opening}`);
    act(() => view.result.current.navigate(-1));
    expect(at(view)).toEqual(["c0", 29]);
  });
});
