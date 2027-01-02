import { Bot, Database, Download, Gauge, RotateCw } from "lucide-react";
import { useId } from "react";
import { Alert, Button, ProgressBar, SegmentedControl } from "../../design";
import { useI18n } from "../../i18n";
import { useInstanceCapabilities, useUserCapabilities } from "../../shared/capabilities";
import { formatMoment } from "../../shared/formatMoment";
import type { AssistantState } from "./assistantState";
import { type EngineChoice, useEngineChoice } from "./engines/useEngineChoice";
import { useEngineLabels } from "./engines/useEngineLabels";
import { installPercent, installStepLabel } from "./installPhase";
import type { AssistantUsage } from "./model";
import { ServerAiNotice } from "./ServerAiNotice";
import type { AssistantAvailability, AssistantInstallState } from "./useAssistantAvailability";
import type { ServerAiConsentControl } from "./useServerAiConsent";
import "./AssistantStatusPanel.css";

// From this share of either limit the panel says that the server engine nears its end (D-711).
const USAGE_NOTICE_PERCENT = 80;

export function AssistantStatusPanel({
  status,
  state = "ready",
  choice: shared,
  installState,
  installProgressId,
  onRetry,
  onInstall,
  usage = null,
  consent,
}: {
  status: AssistantAvailability | null;
  /** What the drawer worked out; a panel on its own speaks of an assistant that answers. */
  state?: AssistantState;
  /** The drawer's engine choice; without one the panel keeps its own. */
  choice?: EngineChoice;
  installState: AssistantInstallState | null;
  installProgressId: string;
  onRetry: () => void;
  onInstall: () => void;
  /** The server engine's usage on a hosted server; null or unmetered shows nothing (T-584). */
  usage?: AssistantUsage | null;
  /** The agreement to an outside provider, on a hosted server (T-713). */
  consent?: ServerAiConsentControl;
}) {
  const { t, locale } = useI18n();
  const capabilities = useInstanceCapabilities();
  // Undefined until the server has said: then neither the button nor the note is true (T-188).
  const installFromHere = capabilities?.assistantInstall;
  // The capabilities say whether this account may use the server's assistant; the
  // status field is the fallback for an older server, and missing means allowed.
  const serverAi = useUserCapabilities().serverAi ?? status?.premium !== false;
  const own = useEngineChoice(status?.premium !== false);
  const choice = shared ?? own;
  const onServer = choice.engine === "server";
  // The browser is still being asked for its graphics chip: say so beside the locked field.
  const checking = state === "checking";
  const EnginePanel = choice.slot?.Panel;
  const engineLabels = useEngineLabels();
  // Without the premium role the server AI stays in the switch, greyed out, and a note says
  // why; the switch is described by it, so keyboard and screen reader reach the reason too
  // (T-275 Nachtrag 3, D-T-61-8a-F2). Only a hosted server has a role to lack; on a computer
  // of one's own the server engine is always on offer. That holds with no other engine as well,
  // where the greyed-out switch is all there is (D-T-275-F1).
  // An older server sends no capabilities: then the premium alert below says it instead.
  const hosted = capabilities?.assistantInstall === false;
  const serverLocked = hosted && !serverAi && !choice.available.includes("server");
  const lockNote = useId();
  const browserNote = useId();
  const described =
    [serverLocked && lockNote, choice.browserUnsupported && browserNote]
      .filter(Boolean)
      .join(" ") || undefined;
  // The usage concerns the server engine only. From 80 % of either limit a notice says so; the
  // fuller window is named, the month on a tie, as it lasts longer (T-584, D-711).
  const metered = onServer && usage?.metered ? usage : null;
  const nearer = metered && (metered.day.percent > metered.month.percent ? "day" : "month");
  const nearShare = metered && nearer ? metered[nearer] : null;
  const options = [
    ...(serverLocked
      ? [
          {
            value: "server" as const,
            label: engineLabels.server,
            disabled: true,
            // The reason is a tooltip on the greyed-out option, not a standing note; it still
            // describes the whole switch for screen readers (T-275-F6).
            hint: t("assistantEngineServerLocked"),
            hintId: lockNote,
          },
        ]
      : []),
    ...choice.available.map((kind) => ({ value: kind, label: engineLabels[kind] })),
    // The chosen engine stays in the switch although it cannot run here, or not yet.
    ...(choice.blocked ? [{ value: choice.engine, label: engineLabels[choice.engine] }] : []),
  ];
  return (
    <>
      {/* Only a real choice is shown: with the server alone nothing changes for the user.
          Before the capabilities arrive no other engine is offered, so no switch can name the
          server engine too early (D-T-275-F3). */}
      {(options.length > 1 || serverLocked || choice.browserUnsupported || checking) && (
        <div className="assistant-engine">
          {(options.length > 1 || serverLocked) && (
            <SegmentedControl
              className="assistant-engine-choice"
              size="compact"
              aria-describedby={described}
              label={t("assistantEngineLabel")}
              value={choice.engine}
              options={options}
              onChange={choice.choose}
            />
          )}
          {checking && (
            <small className="assistant-engine-note">{t("assistantEngineChecking")}</small>
          )}
          {choice.browserUnsupported && (
            <small id={browserNote} className="assistant-engine-note">
              {/* Over plain http the browser offers no WebGPU, whatever it can do (T-685). */}
              {t(
                globalThis.isSecureContext === false
                  ? "assistantEngineNeedsHttps"
                  : choice.tooLittleMemory
                    ? "assistantEngineBrowserTooLittleMemory"
                    : choice.gpuTooLimited
                      ? "assistantEngineBrowserGpuTooLimited"
                      : "assistantEngineBrowserUnsupported",
              )}
            </small>
          )}
        </div>
      )}
      {consent && onServer && serverAi && (
        <ServerAiNotice
          control={consent}
          onUseBrowser={choice.available.includes("webllm") ? () => choice.choose("webllm") : null}
        />
      )}
      {/* No model download where the model cannot run: the note above says why (F-275-2). */}
      {EnginePanel && !choice.blocked && <EnginePanel />}
      <div className="assistant-scope">
        <Database />
        <span>
          <strong>{t("sourcesIndexed", { n: status?.chunks ?? "…" })}</strong>
          <small>{t("sourcesScopeDescription")}</small>
        </span>
      </div>
      {metered && (
        <div className="assistant-scope assistant-usage">
          <Gauge />
          <span>
            <strong>
              {t("assistantUsageLine", {
                day: metered.day.percent,
                month: metered.month.percent,
              })}
            </strong>
            <small>{t("assistantUsageLineHint")}</small>
          </span>
        </div>
      )}
      {nearShare && nearShare.percent >= USAGE_NOTICE_PERCENT && (
        <Alert className="assistant-offline assistant-usage-notice" tone="warning" icon={<Gauge />}>
          <p>
            {t(nearer === "day" ? "assistantUsageNoticeDay" : "assistantUsageNoticeMonth", {
              percent: nearShare.percent,
              time: formatMoment(nearShare.resetAt, locale),
            })}
          </p>
        </Alert>
      )}
      {/* Without the premium role nothing here can help: no model to reach, nothing to install
          (the install would answer 403). Only `false` counts -- older servers send no field. */}
      {/* The note at the switch already says it when the switch shows the server greyed out. */}
      {/* With nothing else to switch to and no note of its own, the greyed-out switch alone
          would leave the reason in a tooltip (F-N23s1-4). */}
      {onServer &&
        status &&
        !serverAi &&
        !checking &&
        (!serverLocked || (!choice.available.length && !choice.browserUnsupported)) && (
          <Alert className="assistant-offline" tone="info" icon={<Bot />}>
            <p>{t("errorAssistantPremiumRequired")}</p>
          </Alert>
        )}
      {onServer && status && serverAi && !status.available && (
        <Alert
          className="assistant-offline"
          tone="warning"
          icon={<Bot />}
          title={t("localModelUnavailable")}
        >
          <p>{status.reason}</p>
          {installState?.running ? (
            <ProgressBar
              id={installProgressId}
              label={installStepLabel(installState, t)}
              value={installPercent(installState)}
              valueLabel={`${installPercent(installState) ?? ""}%`}
              showValue={installPercent(installState) !== undefined}
            />
          ) : status.installed ? (
            <Button
              className="assistant-offline-action"
              size="compact"
              icon={<RotateCw />}
              onClick={onRetry}
            >
              {t("retry")}
            </Button>
          ) : installFromHere === undefined ? null : !installFromHere ? (
            <p className="assistant-offline-note">{t("assistantInstalledByOperator")}</p>
          ) : (
            <Button
              className="assistant-offline-action"
              size="compact"
              icon={<Download />}
              onClick={onInstall}
            >
              {t("installAssistant")}
            </Button>
          )}
          {installState?.error && (
            <Alert className="assistant-offline-error" tone="danger">
              {installState.errorCode === "download_host_changed"
                ? t("installAssistantHostChanged")
                : t("installAssistantError", { error: installState.error })}
            </Alert>
          )}
        </Alert>
      )}
    </>
  );
}
