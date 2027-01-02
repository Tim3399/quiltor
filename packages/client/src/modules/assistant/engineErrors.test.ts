import { describe, expect, it } from "vitest";
import jobSchema from "../../../../../contracts/application-api/assistant-job/v1.schema.json";
import { translateUiMessage } from "../../i18n";
import { ApplicationGatewayError, NetworkFailure } from "../../platform";
import { assistantCallErrorMessage, assistantErrorMessage } from "./engineErrors";
import { GPU_NO_ANSWER, GPU_NOT_BACK, GPU_SILENT } from "./engines/webllm/gpuReturn";
import { DOWNLOAD_SILENT, LOAD_SILENT } from "./engines/webllm/modelStore";
import { RUN_INTERRUPTED, TOO_LITTLE_MEMORY } from "./engines/webllm/resumeExecutor";
import { ANSWER_NOT_DONE, LOAD_NOT_DONE } from "./engines/webllm/webllmExecutor";
import { SaveStuck } from "./onceSaved";

const key = (name: string) => name;

describe("assistantErrorMessage", () => {
  it("words a lost connection from the locale, not from the browser", () => {
    const error = new NetworkFailure("general", new TypeError("Failed to fetch"));
    expect(assistantErrorMessage(error, key as never)).toBe("assistantErrorUnreachable");
  });

  it("keeps a plain TypeError's own text, it is not a lost connection", () => {
    expect(
      assistantErrorMessage(new TypeError("Cannot read properties of undefined"), key as never),
    ).toBe("Cannot read properties of undefined");
  });
});

describe("what the browser engine could not do", () => {
  const failed = (code: string, detail: string) =>
    new ApplicationGatewayError("Assistant request failed.", "unavailable", {
      params: { engineError: { code, detail } },
    });

  it.each([
    ["model not loaded", "assistantEngineErrorModelNotLoaded"],
    [LOAD_NOT_DONE, "assistantEngineErrorLoadNotDone"],
    [ANSWER_NOT_DONE, "assistantEngineErrorAnswerNotDone"],
    [LOAD_SILENT, "assistantEngineErrorLoadSilent"],
    [DOWNLOAD_SILENT, "assistantEngineErrorDownloadSilent"],
    [GPU_NOT_BACK, "assistantEngineErrorGpuNotBack"],
    [GPU_SILENT, "assistantEngineErrorGpuSilent"],
    [GPU_NO_ANSWER, "assistantEngineErrorGpuNoAnswer"],
    [RUN_INTERRUPTED, "assistantEngineErrorInterrupted"],
    [TOO_LITTLE_MEMORY, "assistantEngineBrowserTooLittleMemory"],
    ["toString", "assistantEngineErrorUnavailable"],
  ])("words %s", (detail, words) => {
    expect(assistantErrorMessage(failed("engine_unavailable", detail), key as never)).toBe(words);
  });

  it("has words for every code of the job contract (T-305)", () => {
    const codes = jobSchema.$defs.engineError.properties.code.enum;
    const unknown = codes.filter(
      (code) =>
        assistantErrorMessage(failed(code, ""), key as never) === "assistantEngineErrorUnknown",
    );
    expect(codes.length).toBeGreaterThan(1);
    expect(unknown).toEqual(["client_error"]);
  });

  it("words a save that did not return", () => {
    expect(assistantErrorMessage(new SaveStuck(), key as never)).toBe("assistantErrorSaveStuck");
  });
});

describe("assistantCallErrorMessage", () => {
  it("words a lost connection in German and keeps any other text", () => {
    expect(
      assistantCallErrorMessage(new NetworkFailure("general", new TypeError("Load failed"))),
    ).toBe("Der Server ist nicht erreichbar. Prüfe deine Verbindung und versuche es noch einmal.");
    expect(assistantCallErrorMessage(new TypeError("x is not a function"))).toBe(
      "x is not a function",
    );
  });
});

describe("usage refusals (T-584)", () => {
  const RESET = "2026-12-22T00:00:00Z";
  const words = (name: string, params?: Record<string, string | number>) =>
    params?.time ? `${name}(${params.time})` : name;
  const time = new Date(RESET).toLocaleString("de", { dateStyle: "medium", timeStyle: "short" });

  it.each([
    ["assistant.quota_exceeded", 429, { scope: "day", resetAt: RESET }, "assistantUsageQuota"],
    ["assistant.budget_exhausted", 429, { resetAt: RESET }, "assistantUsageBudget"],
  ])(
    "words a %s refused at submit with its reset time and the browser engine",
    (code, status, params, words_) => {
      const error = new ApplicationGatewayError("Too many requests", code, { params, status });
      expect(assistantErrorMessage(error, words as never, true)).toBe(
        `${words_} assistantUsageResetAt(${time}) assistantUsageBrowserUnaffected`,
      );
    },
  );

  it.each([
    ["assistant.account_blocked", "assistantUsageBlocked"],
    ["assistant.usage_unavailable", "assistantUsageUnavailable"],
  ])("words %s without a reset time, the server sends none", (code, words_) => {
    const error = new ApplicationGatewayError("Refused", code, { params: {} });
    expect(assistantErrorMessage(error, words as never, true)).toBe(
      `${words_} assistantUsageBrowserUnaffected`,
    );
  });

  it("words a job a limit stopped with the job's own reset time", () => {
    const error = new ApplicationGatewayError("Assistant request failed.", "rate_limited", {
      params: { jobError: { code: "assistant.quota_exceeded", resetAt: RESET } },
    });
    expect(assistantErrorMessage(error, words as never, true)).toBe(
      `assistantUsageQuota assistantUsageResetAt(${time}) assistantUsageBrowserUnaffected`,
    );
  });

  it("leaves the browser engine out where none is offered", () => {
    const submit = new ApplicationGatewayError("Refused", "assistant.account_blocked", {
      params: {},
    });
    const job = new ApplicationGatewayError("Assistant request failed.", "rate_limited", {
      params: { jobError: { code: "assistant.quota_exceeded", resetAt: RESET } },
    });
    expect(assistantErrorMessage(submit, words as never)).toBe("assistantUsageBlocked");
    expect(assistantErrorMessage(job, words as never)).toBe(
      `assistantUsageQuota assistantUsageResetAt(${time})`,
    );
  });

  it("puts the whole message together in German", () => {
    const error = new ApplicationGatewayError("Too many requests", "assistant.quota_exceeded", {
      params: { scope: "month", resetAt: RESET },
    });
    const german = (name: string, params?: Record<string, string | number>) =>
      translateUiMessage("de", name as never, params);
    expect(assistantErrorMessage(error, german, true)).toBe(
      `Dein Kontingent für die Server-KI ist aufgebraucht. Am ${time} steht sie dir wieder zur Verfügung. Die KI im Browser ist davon nicht betroffen.`,
    );
  });
});
