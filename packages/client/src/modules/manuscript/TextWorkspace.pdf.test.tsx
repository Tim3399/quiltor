import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ApplicationGatewayError,
  BOOK_PDF_TIMEOUT_CODE,
  createPlatformGateway,
  quiltorClient,
} from "../../platform";
import { createHttpApplicationGateway } from "../../platform/http";
import { figures, manuscript, renderWorkspace } from "./TextWorkspace.testSupport";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function exportBookPdf() {
  renderWorkspace({
    manuscript,
    figures,
    onChange: vi.fn(),
    focus: false,
    onFocus: vi.fn(),
    viewportMode: "wide",
  });
  fireEvent.click(screen.getByRole("button", { name: "Weitere Aktionen" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Buch-PDF" }));
}

describe("TextWorkspace book PDF that does not finish (T-370)", () => {
  it("says the PDF did not finish in time and stops loading after the client limit", async () => {
    vi.spyOn(quiltorClient.application.documents, "bookPdf").mockRejectedValue(
      new ApplicationGatewayError("The book PDF did not finish in time.", BOOK_PDF_TIMEOUT_CODE),
    );

    await exportBookPdf();

    expect(await screen.findByText(/Das Buch-PDF wurde nicht rechtzeitig fertig/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Weitere Aktionen" }));
    const item = await screen.findByRole("menuitem", { name: "Buch-PDF" });
    expect(item).not.toHaveAttribute("aria-disabled", "true");
    expect(screen.queryByRole("menuitem", { name: "Erzeuge PDF …" })).not.toBeInTheDocument();
  });

  it("says the same when the server itself reports the render timed out", async () => {
    vi.spyOn(quiltorClient.application.documents, "bookPdf").mockRejectedValue(
      new ApplicationGatewayError("render failed", "pdf.render_failed", {
        params: { category: "timeout" },
      }),
    );

    await exportBookPdf();

    await waitFor(() =>
      expect(screen.getByText(/Das Buch-PDF wurde nicht rechtzeitig fertig/)).toBeVisible(),
    );
  });
});

describe("TextWorkspace book PDF while the server is busy (D-667)", () => {
  it("says too many book PDFs are being made and to try again in a minute", async () => {
    vi.spyOn(quiltorClient.application.documents, "bookPdf").mockRejectedValue(
      new ApplicationGatewayError("busy", "pdf.render_busy", { retryable: true }),
    );

    await exportBookPdf();

    expect(
      await screen.findByText(
        "Gerade entstehen zu viele Buch-PDFs. Versuche es in einer Minute noch einmal.",
      ),
    ).toBeVisible();
  });
});

describe("TextWorkspace book PDF that cannot be saved (T-292)", () => {
  const REASON = /Die Datei konnte nicht geschrieben werden/;
  const PDF_HEADERS = { "Content-Type": "application/pdf" };

  // The document gateway is the real one; only the server's answer and the host's save are
  // stand-ins, so what the toast says is what saveBookPdf rejects with.
  function renderedButUnsaved(code = "file.write_failed") {
    const save = vi.fn().mockResolvedValue({ status: "failed", code });
    const application = createHttpApplicationGateway(createPlatformGateway({ files: { save } }));
    application.worlds.select("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockImplementation(async () => new Response("pdf", { status: 200, headers: PDF_HEADERS })),
    );
    vi.spyOn(quiltorClient.application.documents, "bookPdf").mockImplementation(() =>
      application.documents.bookPdf(),
    );
    return save;
  }

  it("names the reason instead of saying the PDF could not be made", async () => {
    renderedButUnsaved();

    await exportBookPdf();

    expect(await screen.findByText(REASON)).toBeVisible();
    expect(screen.queryByText("Das Buch-PDF konnte nicht erzeugt werden.")).not.toBeInTheDocument();
  });

  it("says the export could not be saved for a code it has no words for", async () => {
    renderedButUnsaved("file.decode_failed");

    await exportBookPdf();

    expect(await screen.findByText("Der Export konnte nicht gespeichert werden.")).toBeVisible();
    expect(screen.queryByText("Das Buch-PDF konnte nicht erzeugt werden.")).not.toBeInTheDocument();
  });

  it("drops the reason when the next try saves the file", async () => {
    const save = renderedButUnsaved();
    await exportBookPdf();
    await screen.findByText(REASON);
    save.mockResolvedValue({ status: "saved" });

    fireEvent.click(screen.getByRole("button", { name: "Weitere Aktionen" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Buch-PDF" }));

    await waitFor(() => expect(screen.queryByText(REASON)).not.toBeInTheDocument());
  });
});
