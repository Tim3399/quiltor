import { Alert, Button } from "../../../design";
import { useI18n } from "../../../i18n";

/**
 * The bar over an open world whose file is damaged (T-439): saving may still work, but no
 * backup is made any more. The text is offered only while this window holds all of it --
 * a world that did not load would hand out an empty manuscript as if it were saved.
 */
export function WorldDamagedNotice({ onDownload }: { onDownload?: () => void }) {
  const { t } = useI18n();
  return (
    <Alert
      tone="warning"
      role="alert"
      action={
        onDownload && (
          <Button size="compact" onClick={onDownload}>
            {t("worldTextDownload")}
          </Button>
        )
      }
    >
      {t("worldDamagedBar")}
      {onDownload && ` ${t("worldDamagedDownload")}`}
    </Alert>
  );
}
