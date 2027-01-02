import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_BOOK_LAYOUT } from "./bookLayout";
import type { Manuscript } from "./model";

const paged = vi.hoisted(() => ({
  preview: vi.fn(),
  chunkerDestroy: vi.fn(),
  polisherDestroy: vi.fn(),
  // Like Paged.js: the queue takes requestAnimationFrame when it is built, and the preview ends
  // only through it (T-459). Off for the tests that are not about frames.
  framed: false,
}));

const fonts = vi.hoisted(() => ({ load: vi.fn() }));

vi.mock("pagedjs", () => ({
  Previewer: class {
    chunker = {
      destroy: paged.chunkerDestroy,
      hooks: { onOverflow: { register() {} }, afterOverflowRemoved: { register() {} } },
    };
    polisher = { destroy: paged.polisherDestroy };
    tick = globalThis.requestAnimationFrame;
    preview = (...args: unknown[]) =>
      paged.framed
        ? new Promise<void>((done) => this.tick.call(window, () => done())).then(() =>
            paged.preview(...args),
          )
        : paged.preview(...args);
  },
}));

vi.mock("./bookFonts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./bookFonts")>()),
  loadBookFont: fonts.load,
}));

import { deferred } from "../../test/deferred";
import { BookDocument } from "./BookDocument";
// Loaded beforehand: the component imports it on demand, and the fake clock does not wait for it.
import "./bookHyphenation";

const manuscript: Manuscript = {
  chapters: [
    {
      id: "chapter-1",
      title: "Die Ankunft",
      body: "Der Morgen lag still über dem Hafen.",
      note: "",
    },
  ],
  bookLayout: { ...DEFAULT_BOOK_LAYOUT },
};

function appendPage(target: HTMLElement) {
  const pages = document.createElement("div");
  pages.className = "pagedjs_pages";
  const page = document.createElement("div");
  page.className = "pagedjs_page";
  const pageBox = document.createElement("div");
  pageBox.className = "pagedjs_pagebox";
  page.append(pageBox);
  pages.append(page);
  target.append(pages);
}

async function passDebounce() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(250);
  });
}

async function flushPromises() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  fonts.load.mockResolvedValue(undefined);
  paged.preview.mockImplementation(async (_source, _styles, target: HTMLElement) => {
    appendPage(target);
  });
});

afterEach(async () => {
  cleanup();
  await vi.runAllTimersAsync();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("BookDocument in a page nobody sees (T-459)", () => {
  const realFrames = { request: window.requestAnimationFrame, cancel: window.cancelAnimationFrame };
  // A hidden page: frames never come.
  const noFrames = vi.fn((_run: FrameRequestCallback) => 0);

  function seen(state: DocumentVisibilityState) {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
  }

  beforeEach(() => {
    paged.framed = true;
    window.requestAnimationFrame = noFrames;
  });
  afterEach(() => {
    paged.framed = false;
    window.requestAnimationFrame = realFrames.request;
    window.cancelAnimationFrame = realFrames.cancel;
    Reflect.deleteProperty(document, "visibilityState");
  });

  function status(view: ReturnType<typeof render>) {
    return view.container.querySelector(".print-document")?.getAttribute("data-book-ready");
  }

  it("finishes the book although no frame ever comes", async () => {
    seen("hidden");
    const view = render(<BookDocument manuscript={manuscript} />);
    await passDebounce();
    await vi.waitFor(() => expect(status(view)).toBe("true"), { timeout: 2000 });
    expect(noFrames).not.toHaveBeenCalled();
  });

  it("finishes the book in a page that calls itself visible and gets no frame", async () => {
    seen("visible");
    const view = render(<BookDocument manuscript={manuscript} />);
    await passDebounce();
    await vi.waitFor(() => expect(status(view)).toBe("true"), { timeout: 2000 });
    const book = view.container.querySelector(".print-document");
    expect(book?.getAttribute("data-book-frames")).toBe("late");
    expect(book?.getAttribute("data-book-step")).toBe("finishing");
  });

  it("puts the page's own frames back once the book is done, and after a failure", async () => {
    seen("hidden");
    const view = render(<BookDocument manuscript={manuscript} />);
    await passDebounce();
    await vi.waitFor(() => expect(status(view)).toBe("true"), { timeout: 2000 });
    expect(window.requestAnimationFrame).toBe(noFrames);
    cleanup();

    vi.spyOn(console, "error").mockImplementation(() => undefined);
    paged.preview.mockRejectedValueOnce(new Error("broken book"));
    const failing = render(<BookDocument manuscript={manuscript} />);
    await passDebounce();
    await vi.waitFor(
      () =>
        expect(
          failing.container.querySelector(".print-document")?.getAttribute("data-book-error"),
        ).toBe("true"),
      { timeout: 2000 },
    );
    expect(window.requestAnimationFrame).toBe(noFrames);
  });

  it("leaves a page that is seen with its real frames", async () => {
    seen("visible");
    const view = render(<BookDocument manuscript={manuscript} />);
    await passDebounce();
    await flushPromises();
    expect(noFrames).toHaveBeenCalled();
    expect(status(view)).toBe("false");

    // Pagination runs one book at a time, for the whole module: a book left waiting here would
    // hold up every later test in this file. Hand it the frames it asked for and let it finish.
    for (const [run] of noFrames.mock.calls) act(() => run(performance.now()));
    await vi.waitFor(() => expect(status(view)).toBe("true"), { timeout: 2000 });
  });
});

describe("BookDocument pagination lifecycle", () => {
  it.each([
    [true, "Mor\u00adgen"],
    [false, "Morgen"],
  ])("paginates with break places only when hyphenation is %s", async (hyphenation, word) => {
    const bookLayout = { ...DEFAULT_BOOK_LAYOUT, hyphenation };
    render(<BookDocument manuscript={{ ...manuscript, bookLayout }} />);
    await passDebounce();
    await vi.waitFor(() => expect(paged.preview).toHaveBeenCalled());
    expect(paged.preview.mock.calls[0][0]).toContain(`Der ${word} lag`);
  });

  it("does not repaginate when a zoom-only parent rerender leaves the book unchanged", async () => {
    function Parent({ zoom }: { zoom: number }) {
      return (
        <div data-zoom={zoom}>
          <BookDocument manuscript={manuscript} />
        </div>
      );
    }

    const view = render(<Parent zoom={1} />);
    await passDebounce();
    expect(paged.preview).toHaveBeenCalledOnce();
    expect(view.container.querySelector(".print-document")).toHaveAttribute(
      "data-book-ready",
      "true",
    );

    view.rerender(<Parent zoom={1.4} />);
    await flushPromises();

    expect(paged.preview).toHaveBeenCalledOnce();
  });

  it("debounces rapid layout changes and paginates only the latest settings", async () => {
    const view = render(<BookDocument manuscript={manuscript} />);
    view.rerender(
      <BookDocument
        manuscript={{
          ...manuscript,
          bookLayout: { ...DEFAULT_BOOK_LAYOUT, fontFamily: "literata", pageWidthMm: 148 },
        }}
      />,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    view.rerender(
      <BookDocument
        manuscript={{
          ...manuscript,
          bookLayout: {
            ...DEFAULT_BOOK_LAYOUT,
            fontFamily: "source-serif-4",
            pageWidthMm: 170,
          },
        }}
      />,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(249);
    });
    expect(paged.preview).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });

    expect(paged.preview).toHaveBeenCalledOnce();
    expect(fonts.load).toHaveBeenCalledOnce();
    expect(fonts.load).toHaveBeenCalledWith("source-serif-4");
    expect(view.container.querySelector(".print-document")).toHaveAttribute(
      "data-book-width-mm",
      "170",
    );
  });

  it("reports to the callbacks of the latest render, not the ones it started with", async () => {
    const first = vi.fn();
    const latest = vi.fn();
    const view = render(<BookDocument manuscript={manuscript} onReady={first} />);
    view.rerender(<BookDocument manuscript={manuscript} onReady={latest} />);

    await passDebounce();
    await flushPromises();

    expect(latest).toHaveBeenCalledOnce();
    expect(first).not.toHaveBeenCalled();
  });

  it("does not publish stale asynchronous pagination after unmount", async () => {
    const pending = deferred();
    paged.preview.mockImplementation(async (_source, _styles, target: HTMLElement) => {
      appendPage(target);
      await pending.promise;
    });
    const onReady = vi.fn();
    const onError = vi.fn();
    const view = render(
      <BookDocument manuscript={manuscript} onReady={onReady} onError={onError} />,
    );
    await passDebounce();
    expect(document.querySelector(".book-pagination-stage")).not.toBeNull();

    view.unmount();
    pending.resolve();
    await flushPromises();

    expect(onReady).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(document.querySelector(".book-pagination-stage")).toBeNull();
  });

  it("does not publish the pages of settings that were changed while it paginated", async () => {
    const first = deferred();
    const second = deferred();
    paged.preview.mockImplementation(async (_source, _styles, target: HTMLElement) => {
      appendPage(target);
      await (paged.preview.mock.calls.length === 1 ? first.promise : second.promise);
    });
    const onReady = vi.fn();
    const view = render(<BookDocument manuscript={manuscript} onReady={onReady} />);
    await passDebounce();
    expect(paged.preview).toHaveBeenCalledOnce();

    view.rerender(
      <BookDocument
        manuscript={{ ...manuscript, bookLayout: { ...DEFAULT_BOOK_LAYOUT, pageWidthMm: 170 } }}
        onReady={onReady}
      />,
    );
    await passDebounce();
    first.resolve();
    await flushPromises();

    // The newer job now waits in the preview; the older one published nothing.
    await vi.waitFor(() => expect(paged.preview).toHaveBeenCalledTimes(2));
    expect(onReady).not.toHaveBeenCalled();
    expect(view.container.querySelector(".print-document")).toHaveAttribute(
      "data-book-ready",
      "false",
    );
    expect(view.container.querySelector(".pagedjs_page")).toBeNull();

    second.resolve();
    await flushPromises();
    expect(onReady).toHaveBeenCalledOnce();
  });

  it("does not start to paginate a book that was left while its font was loading", async () => {
    const font = deferred();
    fonts.load.mockReturnValue(font.promise);
    const view = render(<BookDocument manuscript={manuscript} />);
    await passDebounce();
    expect(fonts.load).toHaveBeenCalledOnce();

    view.unmount();
    font.resolve();
    await flushPromises();

    expect(paged.preview).not.toHaveBeenCalled();
    expect(document.querySelector(".book-pagination-stage")).toBeNull();
  });

  it("waits for the selected font before starting pagination", async () => {
    const font = deferred();
    fonts.load.mockReturnValue(font.promise);
    render(<BookDocument manuscript={manuscript} />);

    await passDebounce();
    expect(fonts.load).toHaveBeenCalledWith(DEFAULT_BOOK_LAYOUT.fontFamily);
    expect(paged.preview).not.toHaveBeenCalled();

    font.resolve();
    await flushPromises();

    expect(paged.preview).toHaveBeenCalledOnce();
  });

  it.each([
    ["a pagination failure", () => Promise.reject(new Error("pagination failed"))],
    ["an empty pagination result", () => Promise.resolve()],
  ])("publishes the error readiness contract for %s", async (_case, implementation) => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    paged.preview.mockImplementation(async (_source, _styles, target: HTMLElement) => {
      if (_case === "an empty pagination result") return implementation();
      appendPage(target);
      return implementation();
    });
    const onReady = vi.fn();
    const onError = vi.fn();
    const view = render(
      <BookDocument manuscript={manuscript} onReady={onReady} onError={onError} />,
    );

    await passDebounce();
    await flushPromises();

    const root = view.container.querySelector(".print-document");
    expect(root).toHaveAttribute("data-book-ready", "false");
    expect(root).toHaveAttribute("data-book-error", "true");
    expect(root).toHaveAttribute("aria-busy", "false");
    expect(root?.querySelector(".pagedjs_page")).toBeNull();
    expect(onReady).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledOnce();
  });
});
