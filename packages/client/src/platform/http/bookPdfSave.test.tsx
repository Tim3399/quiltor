// The book PDF that cannot be saved, from the document gateway to the message (T-292). It lives
// here because only this folder may compose the HTTP gateway; the workspace comes through the
// module's public entry.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import { loadTextWorkspace } from "../../modules/manuscript";
import { createPlatformGateway, quiltorClient } from "..";
import { createHttpApplicationGateway } from ".";

// Loaded with the file, not inside a test: the first transform of the workspace takes longer
// than a test may run on a busy host.
const { default: TextWorkspace } = await loadTextWorkspace();
const REASON = /Die Datei konnte nicht geschrieben werden/;
const NOT_MADE = "Das Buch-PDF konnte nicht erzeugt werden.";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// The document gateway is the real one; only the server's answer and the host's save are
// stand-ins, so what the message says is what saveBookPdf rejects with.
function renderedButUnsaved(code: string) {
  const save = vi.fn().mockResolvedValue({ status: "failed", code });
  const application = createHttpApplicationGateway(createPlatformGateway({ files: { save } }));
  application.worlds.select("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
  vi.stubGlobal(
    "fetch",
    vi.fn().mockImplementation(async () => {
      return new Response("pdf", { status: 200, headers: { "Content-Type": "application/pdf" } });
    }),
  );
  vi.spyOn(quiltorClient.application.documents, "bookPdf").mockImplementation(() =>
    application.documents.bookPdf(),
  );
  return save;
}

async function chooseBookPdf() {
  fireEvent.click(screen.getByRole("button", { name: "Weitere Aktionen" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Buch-PDF" }));
}

async function exportBookPdf() {
  render(
    <I18nProvider>
      <TextWorkspace
        manuscript={{ chapters: [{ id: "c1", title: "Prolog", body: "Hallo Welt", note: "" }] }}
        figures={{ nodes: [], edges: [] }}
        onChange={vi.fn()}
        focus={false}
        onFocus={vi.fn()}
        viewportMode="wide"
      />
    </I18nProvider>,
  );
  await chooseBookPdf();
}

describe("book PDF that cannot be saved (T-292)", () => {
  it("names the reason instead of saying the PDF could not be made", async () => {
    renderedButUnsaved("file.write_failed");

    await exportBookPdf();

    expect(await screen.findByText(REASON)).toBeVisible();
    expect(screen.queryByText(NOT_MADE)).not.toBeInTheDocument();
  });

  it("says the export could not be saved for a code it has no words for", async () => {
    renderedButUnsaved("file.decode_failed");

    await exportBookPdf();

    expect(await screen.findByText("Der Export konnte nicht gespeichert werden.")).toBeVisible();
    expect(screen.queryByText(NOT_MADE)).not.toBeInTheDocument();
  });

  it("drops the reason when the next try saves the file", async () => {
    const save = renderedButUnsaved("file.write_failed");
    await exportBookPdf();
    await screen.findByText(REASON);
    save.mockResolvedValue({ status: "saved" });

    await chooseBookPdf();

    await waitFor(() => expect(screen.queryByText(REASON)).not.toBeInTheDocument());
  });
});
