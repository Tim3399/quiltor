import { Cpu, Download, Ellipsis, RotateCw, Trash2 } from "lucide-react";
import { type ComponentType, useEffect, useId, useSyncExternalStore } from "react";
import { Alert, Button, DropdownMenu, IconButton, MenuItem, ProgressBar } from "../../../../design";
import { useI18n } from "../../../../i18n";
import { LOAD_SILENT, type ModelStore } from "./modelStore";
import type { RunGuard } from "./runGuard";
import "./WebllmPanel.css";

type PanelGuard = Pick<RunGuard, "check" | "interrupted" | "subscribe">;
const NO_GUARD: PanelGuard = {
  check: async () => false,
  interrupted: () => false,
  subscribe: () => () => {},
};

/**
 * The panel of the in-browser engine in the assistant's status view (T-61 part 7): whether the
 * model is on this device, its download with progress, and the button that removes it again.
 * A loaded model asks nothing of the author, so it is only a quiet status line with its removal
 * in an overflow menu (T-275-F6); only states that need action keep the alert.
 *
 * `guard` knows whether an earlier page ended while the model loaded or answered (T-585): the
 * panel then says so and offers the load, which does not start by itself.
 */
export function createWebllmPanel(store: ModelStore, guard: PanelGuard = NO_GUARD): ComponentType {
  return function WebllmPanel() {
    const { t } = useI18n();
    const progressId = useId();
    const state = useSyncExternalStore(store.subscribe, store.getState);
    const interrupted = useSyncExternalStore(guard.subscribe, guard.interrupted);
    useEffect(() => {
      void store.refresh();
      void guard.check();
    }, []);
    const loaded = state.phase === "downloading" ? Math.round(state.progress * 100) : 0;
    const percent = loaded > 0 && loaded < 100 ? loaded : undefined;
    const download = () => void store.download().catch(() => {});
    const remove = () => void store.remove();
    const removeButton = (
      <Button size="compact" appearance="secondary" icon={<Trash2 />} onClick={remove}>
        {t("webllmRemoveModel")}
      </Button>
    );
    if (state.phase === "ready") {
      const label = t("webllmModelActions");
      return (
        <div className="webllm-status">
          <Cpu aria-hidden="true" />
          <span title={t("webllmReady")}>{t("webllmReadyStatus")}</span>
          <DropdownMenu
            label={label}
            renderTrigger={({ ref, ...triggerProps }) => (
              <IconButton
                {...triggerProps}
                ref={ref}
                size="compact"
                icon={<Ellipsis />}
                label={label}
                title={label}
              />
            )}
          >
            <MenuItem
              icon={<Trash2 />}
              label={t("webllmRemoveModel")}
              tone="danger"
              onSelect={remove}
            />
          </DropdownMenu>
        </div>
      );
    }
    // Told once per absence: a later wait, and the time between two, are shown and not told.
    const silent =
      (state.phase === "waiting" && state.again) || (state.phase === "cached" && state.quiet);
    return (
      <Alert
        className="webllm-panel"
        tone="info"
        icon={<Cpu />}
        title={t("webllmTitle")}
        // Waiting asks nothing of the author, so it is told politely.
        role={state.phase === "waiting" || silent ? "status" : "alert"}
        aria-live={silent ? "off" : undefined}
      >
        {state.phase === "waiting" && <p>{t("webllmWaiting")}</p>}
        {state.phase === "unknown" && <p>{t("webllmChecking")}</p>}
        {state.phase === "absent" && (
          <>
            {interrupted && <p>{t("webllmInterrupted")}</p>}
            <p>{t("webllmAbsent")}</p>
            <div className="webllm-panel-actions">
              <Button size="compact" icon={<Download />} onClick={download}>
                {t("webllmDownload")}
              </Button>
            </div>
          </>
        )}
        {state.phase === "downloading" && (
          <ProgressBar
            id={progressId}
            label={t("webllmDownloading")}
            // No number before the first piece is loaded, and none while the GPU is prepared
            // after the last one: the bar moves instead of standing empty or full (T-530).
            value={percent}
            valueLabel={percent === undefined ? undefined : `${percent}%`}
            showValue
          />
        )}
        {state.phase === "cached" && (
          <>
            <p>{t(interrupted ? "webllmInterrupted" : "webllmCached")}</p>
            <div className="webllm-panel-actions">
              {interrupted && (
                <Button size="compact" icon={<RotateCw />} onClick={download}>
                  {t("retry")}
                </Button>
              )}
              {removeButton}
            </div>
          </>
        )}
        {state.phase === "error" && (
          <>
            <p>
              {state.message === LOAD_SILENT
                ? t("webllmLoadSilent")
                : t("webllmError", { error: state.message })}
            </p>
            <div className="webllm-panel-actions">
              <Button size="compact" icon={<Download />} onClick={download}>
                {t("webllmDownload")}
              </Button>
              {removeButton}
            </div>
          </>
        )}
      </Alert>
    );
  };
}
