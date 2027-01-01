import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { postJson, requestJson } from "./request";

const revisionConflictFixture = JSON.parse(
  readFileSync(
    "contracts/fixtures/application-api/structured-error/revision-conflict.v1.json",
    "utf8",
  ),
) as Record<string, unknown>;

afterEach(() => vi.unstubAllGlobals());

describe("JSON POST delegation", () => {
  it("serializes before starting fetch and omits an unsupplied signal", async () => {
    const body = { title: "Neue Welt", nested: { enabled: true } };
    const fetchMock = vi.fn(() => {
      body.nested.enabled = false;
      return Promise.resolve(new Response('{"ok":true}', { status: 200 }));
    });
    vi.stubGlobal("fetch", fetchMock);

    const request = postJson<{ ok: boolean }>("/api/example?world=first", body);

    expect(fetchMock.mock.calls).toStrictEqual([
      [
        "/api/example?world=first",
        {
          cache: "no-store",
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: '{"title":"Neue Welt","nested":{"enabled":true}}',
        },
      ],
    ]);
    await expect(request).resolves.toEqual({ ok: true });
  });

  it.each([undefined, new AbortController().signal])(
    "preserves an explicitly supplied signal including undefined: %s",
    async (signal) => {
      const fetchMock = vi.fn().mockResolvedValue(new Response('{"ok":true}', { status: 200 }));
      vi.stubGlobal("fetch", fetchMock);

      const request = postJson("/api/example", {}, signal);

      expect(fetchMock.mock.calls).toStrictEqual([
        [
          "/api/example",
          {
            cache: "no-store",
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: "{}",
            signal,
          },
        ],
      ]);
      expect(fetchMock.mock.calls[0]?.[1]?.signal).toBe(signal);
      await expect(request).resolves.toEqual({ ok: true });
    },
  );

  it("throws a serialization error synchronously before delegating", () => {
    const failure = new Error("Serialization failed");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const body = {
      toJSON: () => {
        throw failure;
      },
    };

    expect(() => postJson("/api/example", body)).toThrow(failure);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("throws for circular and BigInt bodies before starting a request", () => {
    const circular: { self?: unknown } = {};
    circular.self = circular;
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    for (const body of [circular, { value: 1n }]) {
      expect(() => postJson("/api/example", body)).toThrow(TypeError);
      expect(fetchMock).not.toHaveBeenCalled();
    }
  });
});

describe("HTTP application errors", () => {
  it("maps HTTP authorization to a transport-neutral stable code", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            ok: false,
            error: { code: "auth.unauthenticated", retryable: false },
          }),
          {
            status: 401,
            headers: { "Content-Type": "application/json" },
          },
        ),
      ),
    );

    const request = requestJson("/api/worlds");

    await expect(request).rejects.toMatchObject({
      code: "auth.unauthenticated",
      category: "unauthorized",
      message: "Bitte melde dich an, um fortzufahren.",
    });
    await expect(request).rejects.not.toHaveProperty("httpStatus");
  });

  it("preserves a structured application error instead of guessing it from HTTP", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            ok: false,
            error: revisionConflictFixture,
          }),
          { status: 409, headers: { "Content-Type": "application/json" } },
        ),
      ),
    );

    const request = requestJson("/api/manuscript");

    await expect(request).rejects.toMatchObject({
      code: "document.revision_conflict",
      category: "conflict",
      message:
        "Die gespeicherte Fassung hat sich geändert. Bewahre deinen Entwurf auf und vergleiche ihn mit der gespeicherten Fassung.",
      params: { document: "manuscript", expected: 11, actual: 12 },
      retryable: true,
    });
  });

  it("says that a failed sign-out left the person signed in", async () => {
    const error = { code: "backup.sign_out_failed", params: {}, retryable: true };
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ ok: false, error }), {
          status: 503,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    );
    await expect(requestJson("/api/backup/logout")).rejects.toMatchObject({
      code: error.code,
      message:
        "Das Abmelden hat nicht geklappt. Du bist weiterhin angemeldet. Versuche es später noch einmal.",
      retryable: true,
    });
  });

  it.each([
    ["backup_content_integrity", "Diese Version ist beschädigt"],
    ["backup_content_unavailable", "Der Inhalt dieser Version konnte nicht abgerufen werden"],
    // A restore has nothing to compare: reload and try again (T-472).
    ["backup.conflicting_request", "Diese Anfrage gehört zu einer anderen Wiederherstellung"],
    ["backup.restore_target_changed", "Die Welt wurde in der Zwischenzeit geändert"],
  ])("gives %s a text of its own instead of the document conflict", async (code, text) => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ ok: false, error: { code, params: {}, retryable: false } }), {
          status: 409,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    );
    const request = requestJson("/api/history/restore");
    await expect(request).rejects.toMatchObject({ code, category: "conflict" });
    await expect(request).rejects.toThrow(text);
    await expect(request).rejects.toThrow("Dein aktueller Stand ist unverändert.");
    await expect(request).rejects.not.toThrow("Fassung");
  });

  function failing(body: unknown, headers: Record<string, string> = {}) {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify(body), {
          status: 400,
          headers: { "Content-Type": "application/json", ...headers },
        }),
      ),
    );
    return requestJson("/api/manuscript");
  }

  it.each([502, 503, 504, 500, 409])(
    "carries the status of the answer, here %i, which the category alone does not tell (T-427)",
    async (status) => {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("{}", { status })));
      await expect(requestJson("/api/test")).rejects.toMatchObject({ status });
    },
  );

  it.each([
    [404, false],
    [409, false],
    [500, true],
    [503, true],
  ])(
    "offers a retry of an answer without an error of its own, here %i, only if the server failed: %s",
    async (status, retryable) => {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("{}", { status })));
      await expect(requestJson("/api/test")).rejects.toMatchObject({ retryable });
    },
  );

  it("carries the server request id from the error body", async () => {
    await expect(
      failing(
        { ok: false, error: { code: "document.invalid_wire", requestId: "k3f9q2m8x1c7v4za" } },
        { "X-Request-Id": "headerid12345678" },
      ),
    ).rejects.toMatchObject({ code: "document.invalid_wire", requestId: "k3f9q2m8x1c7v4za" });
  });

  it("falls back to the X-Request-Id header when the body carries none", async () => {
    await expect(
      failing(
        { ok: false, error: { code: "document.invalid_wire" } },
        { "X-Request-Id": "headerid12345678" },
      ),
    ).rejects.toMatchObject({ requestId: "headerid12345678" });
  });

  it("falls back to the header when the body request id breaks the pattern", async () => {
    await expect(
      failing(
        { ok: false, error: { code: "document.invalid_wire", requestId: "bad id with spaces" } },
        { "X-Request-Id": "headerid12345678" },
      ),
    ).rejects.toMatchObject({ requestId: "headerid12345678" });
  });

  it("leaves the request id empty when neither source is valid", async () => {
    const error = await failing({ ok: false }, { "X-Request-Id": "short" }).catch(
      (e: unknown) => e,
    );
    expect(error).toMatchObject({ code: "invalid_request" });
    expect((error as { requestId?: string }).requestId).toBeUndefined();
  });

  it("carries a 429's Retry-After as params.retryAfter", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          new Response(
            JSON.stringify({ error: { code: "writing_assistance.rate_limited", retryable: true } }),
            { status: 429, headers: { "Content-Type": "application/json", "Retry-After": "3" } },
          ),
        ),
    );

    await expect(requestJson("/api/writing-assistance/check")).rejects.toMatchObject({
      code: "writing_assistance.rate_limited",
      params: { retryAfter: 3 },
    });
  });

  it.each([
    ["storage.read_only", "Speicher ist schreibgeschützt."],
    ["storage.full", "Nicht genug Speicherplatz."],
    ["storage.locked", "Das Projekt ist gerade für Schreibzugriffe gesperrt."],
    ["storage.unavailable", "Quiltor kann gerade nicht auf seine Dateien zugreifen."],
    ["storage.schema_newer", "Diese Daten stammen aus einer neueren Quiltor-Version."],
    ["backup.preview_failed", "Die Sicherung konnte nicht für die Vorschau geöffnet werden."],
    ["sync.forbidden_hosted", "Auf diesem Server gibt es keinen Abgleich mit anderen Geräten."],
    ["install.forbidden_hosted", "Auf diesem Server richtet der Betreiber Erweiterungen ein."],
    ["project_transfer.invalid_archive", "Die Projektdatei ist ungültig oder beschädigt."],
    [
      "project_transfer.unsupported_version",
      "Diese Projektdatei stammt aus einer nicht unterstützten Quiltor-Version.",
    ],
    ["project_transfer.limit_exceeded", "Die Projektdatei überschreitet"],
    ["project_transfer.invalid_asset", "Die Projektdatei enthält eine ungültige"],
    ["project_transfer.publication_failed", "Das neue Projekt konnte nicht veröffentlicht"],
    ["world.quota", "Lösche eine Welt und leere den Papierkorb"],
    ["server.busy", "Der Server ist gerade ausgelastet. Versuche es gleich erneut."],
    ["pdf.render_busy", "Gerade entstehen zu viele Buch-PDFs."],
    ["history.comparison_busy", "Gerade laufen noch andere Vergleiche."],
    ["history.comparison_unavailable", "Hiermit lässt sich nichts mehr vergleichen"],
    ["world.preview_quota", "Es sind schon zu viele unveränderte Beispielwelten offen."],
    ["server.storage_low", "Auf diesem Server kann gerade nichts Neues angelegt werden"],
  ])("gives %s a concrete recovery message", async (code, messageStart) => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: { code, retryable: true } }), {
          status: 503,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    );

    await expect(requestJson("/api/manuscript")).rejects.toMatchObject({
      code,
      category: "unavailable",
      message: expect.stringContaining(messageStart),
    });
  });

  it("tells the author how to keep the text of a save the server cannot place (T-556)", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          new Response(
            JSON.stringify({ error: { code: "document.revision_required", retryable: false } }),
            { status: 428, headers: { "Content-Type": "application/json" } },
          ),
        ),
    );

    await expect(requestJson("/api/manuscript")).rejects.toMatchObject({
      code: "document.revision_required",
      category: "invalid_request",
      message: expect.stringMatching(/nicht gespeichert.*„Entwurf retten“/),
    });
  });

  it.each([
    ["place_map.image_rejected", "Das Bild kann nicht verwendet werden."],
    ["place_map.invalid_encoding", "Das Bild konnte nicht übertragen werden."],
    ["place_map.invalid_request", "Das Bild konnte nicht übertragen werden. Versuche es erneut."],
  ])("gives %s its concrete image-upload message", async (code, messageStart) => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: { code, retryable: false } }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    );

    await expect(requestJson("/api/place-maps")).rejects.toMatchObject({
      code,
      category: "invalid_request",
      message: expect.stringContaining(messageStart),
      retryable: false,
    });
  });

  function failingWith(status: number, error: Record<string, unknown>) {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error }), {
          status,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    );
    return requestJson("/api/assistant/jobs");
  }

  it("tells a user without the premium role why the assistant does not work", async () => {
    await expect(
      failingWith(403, { code: "assistant.premium_required", retryable: false }),
    ).rejects.toMatchObject({
      code: "assistant.premium_required",
      message:
        "Der KI-Assistent auf diesem Server steht nur mit Premium-Berechtigung zur Verfügung.",
    });
  });

  it("reads a refused file and a cloud without an answer as unavailable, never as forbidden", async () => {
    // "unavailable" is what keeps the draft (useDrafts) and invites another try.
    const generic = "Quiltor ist vorübergehend nicht erreichbar. Versuche es gleich erneut.";
    for (const [status, code, category, message] of [
      [503, "storage.read_only", "unavailable", undefined],
      [503, "storage.locked", "unavailable", undefined],
      [503, "storage.unavailable", "unavailable", undefined],
      [502, "sync.unavailable", "unavailable", generic],
      [504, "application.gateway_timeout", "unavailable", generic],
      [403, "request.forbidden", "forbidden", undefined],
    ] as const) {
      const retryable = status !== 403;
      await expect(failingWith(status, { code, retryable })).rejects.toMatchObject({
        code,
        category,
        retryable,
        status,
        ...(message ? { message } : {}),
      });
    }
  });

  it("names the server's own limit when too many jobs are open", async () => {
    await expect(
      failingWith(429, {
        code: "assistant.too_many_jobs",
        params: { limit: 3 },
        retryable: true,
      }),
    ).rejects.toMatchObject({
      code: "assistant.too_many_jobs",
      message: "Du hast schon 3 offene Aufträge. Warte, bis einer fertig ist.",
      retryable: true,
    });
  });

  it("names a limit of one job in the singular", async () => {
    await expect(
      failingWith(429, { code: "assistant.too_many_jobs", params: { limit: 1 }, retryable: true }),
    ).rejects.toMatchObject({
      message: "Du hast schon 1 offenen Auftrag. Warte, bis er fertig ist.",
    });
  });

  it("falls back to the generic message when the job limit is missing or not a number", async () => {
    for (const params of [{}, { limit: "3" }, { limit: 0 }]) {
      const error = (await failingWith(429, {
        code: "assistant.too_many_jobs",
        params,
        retryable: true,
      }).catch((caught: unknown) => caught)) as Error;
      expect(error.message).not.toContain("{limit}");
      expect(error.message).not.toMatch(/offenen? Auftr/);
    }
  });
});
