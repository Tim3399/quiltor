import { Button, EmptyState, ProgressBar } from "../../design";
import { useI18n } from "../../i18n";
import type { WritingAssistanceStatus } from "../../platform";
import { installAllowed, useInstanceCapabilities } from "../../shared/capabilities";
import type { GrammarPhase } from "./WritingAidInspector.types";

interface GrammarMissingProps {
  status: WritingAssistanceStatus | null;
  phase: GrammarPhase;
  onInstall: () => void;
}

/** Why there is no LanguageTool, and what can be done; the same in every tab that needs it. */
export function GrammarMissing({ status, phase, onInstall }: GrammarMissingProps) {
  const { t } = useI18n();
  const grammar = status?.grammar;
  // A configured external server replaces the local LanguageTool, so neither
  // Java nor the download applies; without the opt-in it is simply not enabled.
  const external = !!grammar?.externalConfigured;
  const externalBlocked = external && !grammar?.externalEnabled;
  // Installing LanguageTool cannot succeed without Java, so the panel says what
  // is missing instead of offering a download that ends in an error.
  const javaMissing =
    !!grammar && (grammar.javaVersion === null || grammar.javaVersion < grammar.javaRequired);
  // A hosted server's operator installs LanguageTool; the panel never offers it there.
  // Both flags count, as the two installable fields did before T-102.
  const capabilities = useInstanceCapabilities();
  const installable =
    installAllowed(capabilities?.grammarInstall, grammar?.installable) &&
    installAllowed(capabilities?.writingDataInstall, status?.installable);

  if (grammar?.available) return null;
  return (
    <EmptyState
      className="writing-data-state"
      title={
        externalBlocked
          ? t("grammarExternalOptInRequired")
          : javaMissing
            ? t("grammarJavaMissing").replace("{version}", String(grammar.javaRequired))
            : t("grammarUnavailable")
      }
      headingLevel={3}
      size="compact"
      actions={
        !installable ? (
          <p className="writing-data-state__note">{t("writingInstalledByOperator")}</p>
        ) : !external && !javaMissing && !grammar?.installed ? (
          <Button
            onClick={onInstall}
            loading={phase === "installing"}
            loadingLabel={t("grammarInstalling")}
          >
            {phase === "installing" ? t("grammarInstalling") : t("grammarInstall")}
          </Button>
        ) : undefined
      }
    >
      {t("grammarBrowserFallback")}
      {phase === "installing" && <ProgressBar label={t("grammarInstalling")} />}
    </EmptyState>
  );
}

/** LanguageTool's name, version and licence, wherever its findings are shown. */
export function GrammarAttribution({ status }: { status: WritingAssistanceStatus | null }) {
  const { t } = useI18n();
  const grammar = status?.grammar;
  if (!grammar?.installed && !grammar?.externalEnabled) return null;
  return (
    <footer className="writing-attribution">
      <span>{t("writingAttribution")}</span>
      <ul>
        <li>
          LanguageTool {grammar.version} · {grammar.download.license}
        </li>
      </ul>
    </footer>
  );
}
