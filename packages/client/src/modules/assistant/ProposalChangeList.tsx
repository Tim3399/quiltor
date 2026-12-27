import { Checkbox } from "../../design";
import { useI18n } from "../../i18n";
import type { ProposalChange } from "./proposals";

/** What accepting a proposal changes, field by field. A written text of the author's stands beside
 * the proposed one and is replaced only where ticked. */
export function ProposalChangeList({
  changes,
  replace = [],
  disabled,
  onReplaceChange,
}: {
  changes: ProposalChange[];
  replace?: string[];
  disabled?: boolean;
  onReplaceChange: (replace: string[]) => void;
}) {
  const { t } = useI18n();
  if (!changes.length) return null;
  return (
    <dl className="assistant-proposal-changes">
      {changes.map(({ key, field, before, after, choose, cut }) => {
        const name = typeof field === "string" ? t(field) : field.name;
        return (
          <div key={key}>
            <dt>{name}</dt>
            {before !== undefined && (
              <dd className="assistant-proposal-change-before">
                <span>{t("proposalBefore")}</span> {before}
              </dd>
            )}
            <dd>
              {before !== undefined && <span>{t("proposalSuggested")} </span>}
              {after}
            </dd>
            {cut && (
              <dd>
                <span>{t("proposalCut", { limit: cut })}</span>
              </dd>
            )}
            {choose && (
              <dd>
                <Checkbox
                  label={t("proposalReplace")}
                  aria-label={`${t("proposalReplace")}: ${name}`}
                  checked={replace.includes(key)}
                  disabled={disabled}
                  onChange={() =>
                    onReplaceChange(
                      replace.includes(key)
                        ? replace.filter((item) => item !== key)
                        : [...replace, key],
                    )
                  }
                />
              </dd>
            )}
          </div>
        );
      })}
    </dl>
  );
}
