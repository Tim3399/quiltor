import { afterEach, describe, expect, it, vi } from "vitest";
import { response } from "../../test/response";
import { NetworkFailure } from "../application";
import {
  createWritingAssistanceHttpGateway,
  GRAMMAR_TAB_HEADER,
  grammarTabId,
} from "./writingAssistance";

afterEach(() => vi.unstubAllGlobals());

describe("writing-assistance status decoding", () => {
  it("reads the recorded sources and drops what is not a source", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        response({
          ok: true,
          installed: true,
          stale: false,
          version: "1",
          sources: {},
          installed_sources: [
            { name: "Wiktionary", url: "https://x.example/", license: "CC", license_url: 7 },
            { url: "https://nameless.example/" },
            "text",
            null,
          ],
        }),
      ),
    );

    const status = await createWritingAssistanceHttpGateway().status();

    expect(status.installedSources).toEqual([
      { name: "Wiktionary", url: "https://x.example/", license: "CC", licenseUrl: "" },
    ]);
  });

  it("treats a missing or malformed list as no recorded sources", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(
          response({ ok: true, installed: false, stale: false, version: null, sources: {} }),
        )
        .mockResolvedValueOnce(
          response({
            ok: true,
            installed: false,
            stale: false,
            version: null,
            sources: {},
            installed_sources: { name: "x" },
          }),
        ),
    );

    const gateway = createWritingAssistanceHttpGateway();
    expect((await gateway.status()).installedSources).toEqual([]);
    expect((await gateway.status()).installedSources).toEqual([]);
  });
});

describe("writing-assistance HTTP port", () => {
  it("preserves exact POST requests, body order, locales, and signal presence", async () => {
    const controller = new AbortController();
    const cases = [
      {
        name: "install data",
        invoke: (_signal?: AbortSignal) => createWritingAssistanceHttpGateway().installData(),
        response: { ok: true, version: "2026.08", entries: 42 },
        url: "/api/writing-assistance/install",
        body: "{}",
        signal: false,
      },
      {
        name: "lookup with signal",
        invoke: (signal?: AbortSignal) =>
          createWritingAssistanceHttpGateway().lookup("en-GB", "translation", "gehen", signal),
        response: {
          ok: true,
          query: "gehen",
          language: "en-GB",
          mode: "translation",
          version: "1",
          results: [],
        },
        url: "/api/writing-assistance/lookup",
        body: '{"language":"en-GB","mode":"translation","query":"gehen"}',
        signal: true,
      },
      {
        name: "lookup with explicit undefined signal",
        invoke: (signal?: AbortSignal) =>
          createWritingAssistanceHttpGateway().lookup("de-DE", "dictionary", "gehen", signal),
        response: {
          ok: true,
          query: "gehen",
          language: "de-DE",
          mode: "dictionary",
          version: "1",
          results: [],
        },
        url: "/api/writing-assistance/lookup",
        body: '{"language":"de-DE","mode":"dictionary","query":"gehen"}',
        signal: undefined,
      },
      {
        name: "install grammar",
        invoke: (_signal?: AbortSignal) => createWritingAssistanceHttpGateway().installGrammar(),
        response: { ok: true, installed: true },
        url: "/api/writing-assistance/grammar/install",
        body: "{}",
        signal: false,
      },
      {
        name: "check grammar with signal",
        invoke: (signal?: AbortSignal) =>
          createWritingAssistanceHttpGateway().checkGrammar(
            "Dass ist ein Test.",
            ["Quiltor"],
            ["punctuation"],
            signal,
          ),
        response: { ok: true, language: "de-DE", issues: [] },
        url: "/api/writing-assistance/check",
        body: '{"language":"de-DE","text":"Dass ist ein Test.","customWords":["Quiltor"],"groupsOff":["punctuation"]}',
        signal: true,
      },
      {
        name: "check grammar with explicit undefined signal",
        invoke: (signal?: AbortSignal) =>
          createWritingAssistanceHttpGateway().checkGrammar("Ein Satz.", [], [], signal),
        response: { ok: true, language: "de-DE", issues: [] },
        url: "/api/writing-assistance/check",
        body: '{"language":"de-DE","text":"Ein Satz.","customWords":[],"groupsOff":[]}',
        signal: undefined,
      },
      {
        name: "check style with signal",
        invoke: (signal?: AbortSignal) =>
          createWritingAssistanceHttpGateway().checkStyle(
            "Ein Satz.",
            { groupsOff: ["passive"], thresholds: { longSentence: 30 } },
            signal,
          ),
        response: { ok: true, language: "de-DE", issues: [] },
        url: "/api/writing-assistance/style",
        body: '{"language":"de-DE","text":"Ein Satz.","groupsOff":["passive"],"thresholds":{"longSentence":30}}',
        signal: true,
      },
    ];

    for (const requestCase of cases) {
      const fetchMock = vi.fn().mockResolvedValue(response(requestCase.response));
      vi.stubGlobal("fetch", fetchMock);
      const signal = requestCase.signal === true ? controller.signal : undefined;

      const request = requestCase.invoke(signal);

      expect(fetchMock.mock.calls, requestCase.name).toStrictEqual([
        [
          requestCase.url,
          {
            cache: "no-store",
            method: "POST",
            headers: /\/(check|style)$/.test(requestCase.url)
              ? { "Content-Type": "application/json", [GRAMMAR_TAB_HEADER]: grammarTabId }
              : { "Content-Type": "application/json" },
            body: requestCase.body,
            ...(requestCase.signal === false ? {} : { signal }),
          },
        ],
      ]);
      if (requestCase.signal !== false) {
        expect(fetchMock.mock.calls[0]?.[1]).toHaveProperty("signal");
        expect(fetchMock.mock.calls[0]?.[1]?.signal).toBe(signal);
      }
      await expect(request).resolves.toBeDefined();
    }
  });

  it("exposes status and install operations on their explicit routes", async () => {
    const grammar = {
      supported: true,
      unsupportedReason: "",
      available: true,
      installed: false,
      running: false,
      version: "6.5",
      javaVersion: 21,
      javaRequired: 17,
      externalConfigured: false,
      externalEnabled: false,
      download: { url: "https://download.example.test", checksum: "sha256", license: "LGPL" },
    };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        response({
          ok: true,
          installed: true,
          stale: false,
          version: "2026.08",
          sources: {
            dictionary: {
              version: "1",
              url: "https://source.example.test",
              checksum: "abc",
              license: "CC-BY",
              attribution: "Example",
            },
          },
          grammar,
        }),
      )
      .mockResolvedValueOnce(response({ ok: true, version: "2026.08", entries: 42 }))
      .mockResolvedValueOnce(response({ ok: true, ...grammar, installed: true }));
    vi.stubGlobal("fetch", fetchMock);
    const writingAssistance = createWritingAssistanceHttpGateway();

    await expect(writingAssistance.status()).resolves.toMatchObject({
      ok: true,
      version: "2026.08",
      grammar,
    });
    await writingAssistance.installData();
    await writingAssistance.installGrammar();

    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "/api/writing-assistance/status",
      "/api/writing-assistance/install",
      "/api/writing-assistance/grammar/install",
    ]);
    for (const index of [1, 2]) {
      expect(fetchMock.mock.calls[index]?.[1]).toEqual(
        expect.objectContaining({ method: "POST", body: "{}" }),
      );
    }
  });

  it("maps wire language to locale and forwards lookup cancellation", async () => {
    const controller = new AbortController();
    const fetchMock = vi.fn().mockResolvedValue(
      response({
        ok: true,
        query: "gehen",
        language: "en-GB",
        mode: "translation",
        version: "1",
        results: [
          {
            lemma: "go",
            partOfSpeech: "verb",
            meaning: "move",
            values: ["go", "walk"],
            source: "dictionary",
          },
        ],
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      createWritingAssistanceHttpGateway().lookup(
        "en-GB",
        "translation",
        "gehen",
        controller.signal,
      ),
    ).resolves.toMatchObject({ locale: "en-GB", mode: "translation" });

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/writing-assistance/lookup",
      expect.objectContaining({
        method: "POST",
        signal: controller.signal,
        body: JSON.stringify({ language: "en-GB", mode: "translation", query: "gehen" }),
      }),
    );
  });

  it("sends the deterministic grammar locale and maps it back to the application model", async () => {
    const controller = new AbortController();
    const issue = {
      id: "issue-1",
      from: 0,
      to: 3,
      ruleId: "RULE",
      category: "grammar",
      message: "Prüfen",
      replacements: ["Das"],
    };
    const fetchMock = vi
      .fn()
      .mockResolvedValue(response({ ok: true, language: "de-DE", issues: [issue] }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      createWritingAssistanceHttpGateway().checkGrammar(
        "Dass ist ein Test.",
        ["Quiltor"],
        [],
        controller.signal,
      ),
    ).resolves.toEqual({ ok: true, locale: "de-DE", issues: [issue] });

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/writing-assistance/check",
      expect.objectContaining({
        signal: controller.signal,
        body: JSON.stringify({
          language: "de-DE",
          text: "Dass ist ein Test.",
          customWords: ["Quiltor"],
          groupsOff: [],
        }),
      }),
    );
  });

  it("marks what the style run found, and only that", async () => {
    const issue = {
      id: "style-1",
      from: 0,
      to: 3,
      ruleId: "FILLER_WORDS_DE",
      category: "fillerWord",
      message: "Füllwort",
      replacements: [],
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => response({ ok: true, language: "de-DE", issues: [issue] })),
    );
    const gateway = createWritingAssistanceHttpGateway();
    const style = await gateway.checkStyle("Nun ja.", { groupsOff: [], thresholds: {} });
    expect(style.issues).toEqual([{ ...issue, style: true }]);
    // An older server does not say how far it came.
    expect(style.paragraphs).toBeUndefined();
    expect((await gateway.checkGrammar("Nun ja.", [], [])).issues).toEqual([issue]);
  });

  it("names this tab with one id that the server accepts as a key", async () => {
    const fetchMock = vi.fn(async () => response({ ok: true, language: "de-DE", issues: [] }));
    vi.stubGlobal("fetch", fetchMock);
    const gateway = createWritingAssistanceHttpGateway();
    await gateway.checkGrammar("Ein Satz.", [], []);
    await createWritingAssistanceHttpGateway().checkGrammar("Noch ein Satz.", [], []);

    const tabs = fetchMock.mock.calls.map(
      (call) => (call as unknown as [string, RequestInit])[1].headers as Record<string, string>,
    );
    expect(tabs[0]?.[GRAMMAR_TAB_HEADER]).toBe(grammarTabId);
    expect(tabs[1]?.[GRAMMAR_TAB_HEADER]).toBe(grammarTabId);
    expect(grammarTabId).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
  });

  it("preserves structured HTTP rejections for every POST operation", async () => {
    const operations = [
      () => createWritingAssistanceHttpGateway().installData(),
      () => createWritingAssistanceHttpGateway().lookup("de-DE", "dictionary", "Wort"),
      () => createWritingAssistanceHttpGateway().installGrammar(),
      () => createWritingAssistanceHttpGateway().checkGrammar("Ein Satz.", [], []),
    ];

    for (const invoke of operations) {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          new Response(
            JSON.stringify({
              ok: false,
              error: {
                code: "writing_assistance.unavailable",
                params: { component: "dictionary" },
                retryable: true,
              },
            }),
            { status: 503, headers: { "Content-Type": "application/json" } },
          ),
        ),
      );

      await expect(invoke()).rejects.toMatchObject({
        code: "writing_assistance.unavailable",
        category: "unavailable",
        params: { component: "dictionary" },
        retryable: true,
      });
    }
  });

  it("words a lost connection for every POST operation and leaves an abort alone", async () => {
    const operations = [
      () => createWritingAssistanceHttpGateway().installData(),
      () => createWritingAssistanceHttpGateway().lookup("de-DE", "dictionary", "Wort"),
      () => createWritingAssistanceHttpGateway().installGrammar(),
      () => createWritingAssistanceHttpGateway().checkGrammar("Ein Satz.", [], []),
    ];

    const lost = new TypeError("fetch failed");
    const abort = new DOMException("cancelled", "AbortError");
    for (const invoke of operations) {
      vi.stubGlobal("fetch", vi.fn().mockRejectedValue(lost));
      const failure = await invoke().catch((error) => error);
      expect(failure).toBeInstanceOf(NetworkFailure);
      expect(failure).toMatchObject({
        message:
          "Quiltor ist gerade nicht erreichbar. Prüfe deine Verbindung und versuche es erneut.",
        cause: lost,
      });
      vi.stubGlobal("fetch", vi.fn().mockRejectedValue(abort));
      await expect(invoke()).rejects.toBe(abort);
    }
  });

  it("keeps undecoded install results and current malformed decoder failures", async () => {
    const passthrough = { ok: "not validated", extra: { retained: true } };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(response(passthrough))
      .mockResolvedValueOnce(response(passthrough))
      .mockResolvedValueOnce(new Response("not JSON", { status: 200 }))
      .mockResolvedValueOnce(new Response("not JSON", { status: 200 }))
      .mockResolvedValueOnce(response({ ok: true, language: "de-DE" }))
      .mockResolvedValueOnce(response({ ok: true, language: "de-DE" }));
    vi.stubGlobal("fetch", fetchMock);
    const gateway = createWritingAssistanceHttpGateway();

    await expect(gateway.installData()).resolves.toStrictEqual(passthrough);
    await expect(gateway.installGrammar()).resolves.toStrictEqual(passthrough);
    await expect(gateway.installData()).resolves.toBeNull();
    await expect(gateway.installGrammar()).resolves.toBeNull();
    await expect(gateway.lookup("de-DE", "dictionary", "Wort")).rejects.toBeInstanceOf(TypeError);
    await expect(gateway.checkGrammar("Ein Satz.", [], [])).rejects.toBeInstanceOf(TypeError);
  });
});
