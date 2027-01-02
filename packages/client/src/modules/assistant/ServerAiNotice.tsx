import { ShieldCheck } from "lucide-react";
import { useRef } from "react";
import { Alert, Button } from "../../design";
import { useI18n } from "../../i18n";
import { formatMoment } from "../../shared/formatMoment";
import type { ServerAiConsentControl } from "./useServerAiConsent";

/**
 * What goes to the outside provider, asked before the first use, and the same place to take
 * the agreement back (T-713, D-887).
 */
export function ServerAiNotice({
  control,
  onUseBrowser,
}: {
  control: ServerAiConsentControl;
  /** Null where the browser AI is not on offer here. */
  onUseBrowser: (() => void) | null;
}) {
  const { t, locale } = useI18n();
  const sectionRef = useRef<HTMLElement>(null);
  const { consent, busy, error } = control;
  if (!consent?.required) return null;
  // The button that was pressed goes with the answer; the focus stays here, not on the page.
  const answer = async (change: () => Promise<boolean>) => {
    if (await change()) sectionRef.current?.focus();
  };
  return (
    <section
      ref={sectionRef}
      className="assistant-consent"
      tabIndex={-1}
      aria-label={t("assistantConsentLabel")}
    >
      {consent.agreed ? (
        <div className="assistant-consent-agreed">
          <small>
            {t("assistantConsentAgreed", {
              time: consent.agreedAt ? formatMoment(consent.agreedAt, locale) : "",
            })}
          </small>
          <Button
            size="compact"
            appearance="secondary"
            disabled={busy}
            onClick={() => void answer(control.withdraw)}
          >
            {t("assistantConsentWithdraw")}
          </Button>
        </div>
      ) : (
        <Alert
          className="assistant-consent-alert assistant-consent-ask"
          tone="info"
          role="note"
          icon={<ShieldCheck />}
          title={t("assistantConsentTitle")}
        >
          <p>{t("assistantConsentWhat")}</p>
          <p>{t("assistantConsentWhere")}</p>
          <p>{t("assistantConsentWithout")}</p>
          <div className="assistant-consent-actions">
            <Button size="compact" disabled={busy} onClick={() => void answer(control.agree)}>
              {t("assistantConsentAgree")}
            </Button>
            {onUseBrowser && (
              <Button size="compact" appearance="secondary" onClick={onUseBrowser}>
                {t("assistantConsentUseBrowser")}
              </Button>
            )}
          </div>
        </Alert>
      )}
      {error && (
        <Alert className="assistant-consent-alert" tone="danger">
          <p>{error}</p>
        </Alert>
      )}
    </section>
  );
}
