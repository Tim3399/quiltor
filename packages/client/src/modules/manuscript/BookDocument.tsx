import { useEffect, useMemo, useRef, useState } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { useLatest } from "../../shared/hooks/useLatest";
import { BookContent } from "./BookContent";
import { loadBookFont } from "./bookFonts";
import { resolveBookLayout } from "./bookLayout";
import { annotateBookPages, type BookPage, bookStyles } from "./bookPagination";
import { breakBehindSoftHyphen, hyphenAtPageEnd } from "./bookWordBreaks";
import { framesWhileHidden } from "./framesWhileHidden";
import type { Manuscript } from "./model";
import "./BookDocument.css";
import "./PrintDocument.css";

export type { BookPage } from "./bookPagination";

// Paged.js owns document-level styles. Serialize jobs, including StrictMode remounts,
// and dispose stale jobs before they can publish a result or modify another layout.
let paginationQueue = Promise.resolve();

export function BookDocument({
  manuscript,
  worldTitle,
  onReady,
  onUpdating,
  onError,
}: {
  manuscript: Manuscript;
  worldTitle?: string;
  onReady?: (pages: BookPage[]) => void;
  onUpdating?: () => void;
  onError?: () => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  // Read only, by the pagination effect and its async job, which outlive the render.
  const callbacksRef = useLatest({ onReady, onUpdating, onError });
  const [status, setStatus] = useState<"updating" | "ready" | "error">("updating");
  const settings = useMemo(() => resolveBookLayout(manuscript.bookLayout), [manuscript.bookLayout]);
  const date = useMemo(() => new Date().toLocaleDateString("de-DE"), []);
  const source = useMemo(
    () =>
      renderToStaticMarkup(
        <BookContent
          manuscript={manuscript}
          settings={settings}
          worldTitle={worldTitle}
          date={date}
        />,
      ),
    [manuscript, settings, worldTitle, date],
  );

  useEffect(() => {
    let cancelled = false;
    let dispose: (() => void) | undefined;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- this effect is the start of the debounced pagination job: it announces "updating" to the parent through onUpdating (an outward call that cannot run in render) and sets the matching status in the same step; the job later sets "ready" or "error" from its own async callbacks, so status stays tied to the job rather than derived from props
    setStatus("updating");
    callbacksRef.current.onUpdating?.();
    // Debounce settings changes; zoom and scrolling never enter this effect.
    const timer = setTimeout(() => {
      paginationQueue = paginationQueue
        .catch(() => {})
        .then(async () => {
          if (cancelled || !host.current) return;
          // How far the book is, for the one who waits for it from outside (T-336-F2).
          const step = (name: "loading" | "pages" | "finishing") =>
            host.current?.setAttribute("data-book-step", name);
          step("loading");
          let stage: HTMLDivElement | undefined;
          let previewer: import("pagedjs").Previewer | undefined;
          let printStyle: HTMLStyleElement | undefined;
          const cleanup = () => {
            if (previewer) {
              try {
                previewer.chunker.destroy();
              } catch {
                /* Partial pagination has no page template. */
              }
              try {
                previewer.polisher.destroy();
              } catch {
                /* A failed stylesheet may not be initialized. */
              }
            }
            printStyle?.remove();
            stage?.remove();
          };
          try {
            const [{ Previewer }, hyphenation] = await Promise.all([
              import("pagedjs"),
              settings.hyphenation ? import("./bookHyphenation") : undefined,
              loadBookFont(settings.fontFamily),
            ]);
            if (cancelled) return;
            step("pages");
            stage = document.createElement("div");
            stage.className = "book-pagination-stage";
            stage.setAttribute("aria-hidden", "true");
            stage.style.width = `${settings.pageWidthMm}mm`;
            document.body.append(stage);
            // A hidden page gets no animation frames, and Paged.js waits for them; it reads
            // the function when the Previewer is built (T-459, the desktop's print window).
            const restoreFrames = framesWhileHidden(() =>
              host.current?.setAttribute("data-book-frames", "late"),
            );
            try {
              previewer = new Previewer();
              previewer.chunker.hooks.onOverflow.register(breakBehindSoftHyphen);
              previewer.chunker.hooks.afterOverflowRemoved.register(hyphenAtPageEnd);
              await previewer.preview(
                hyphenation?.withSoftHyphens(source) ?? source,
                [{ [document.baseURI]: bookStyles(settings) }],
                stage,
              );
            } finally {
              restoreFrames();
            }
            if (cancelled || !host.current) {
              cleanup();
              return;
            }
            step("finishing");
            hyphenation?.removeUnusedSoftHyphens(stage);
            const pages = annotateBookPages(stage, settings);
            if (!pages.length) throw new Error("Book pagination produced no pages");
            // The PDF printer receives paginated sheets, with no second set of margins.
            printStyle = document.createElement("style");
            printStyle.media = "print";
            printStyle.textContent = `@page { size: ${settings.pageWidthMm}mm ${settings.pageHeightMm}mm; margin: 0 !important; }`;
            document.head.append(printStyle);
            host.current.replaceChildren(...Array.from(stage.children));
            stage.remove();
            const book = host.current;
            if (hyphenation) book.addEventListener("copy", hyphenation.copyWithoutSoftHyphens);
            dispose = () => {
              if (hyphenation) book.removeEventListener("copy", hyphenation.copyWithoutSoftHyphens);
              cleanup();
            };
            setStatus("ready");
            callbacksRef.current.onReady?.(pages);
          } catch (error) {
            cleanup();
            if (!cancelled) {
              console.error("Book pagination failed", error);
              setStatus("error");
              callbacksRef.current.onError?.();
            }
          }
        });
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      dispose?.();
    };
  }, [source, settings]);

  return (
    <div
      ref={host}
      className="print-document"
      lang="de"
      aria-busy={status === "updating"}
      data-book-ready={status === "ready" ? "true" : "false"}
      data-book-error={status === "error" ? "true" : "false"}
      data-book-width-mm={settings.pageWidthMm}
      data-book-height-mm={settings.pageHeightMm}
    />
  );
}
