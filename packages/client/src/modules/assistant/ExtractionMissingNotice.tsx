import { Alert } from "../../design";
import { type MessageKey, type Translate, useI18n } from "../../i18n";
import type { AssistantReply, ExtractionMissing } from "./model";
import "./ExtractionMissingNotice.css";

const REASONS: Record<ExtractionMissing["reason"], MessageKey> = {
  timeout: "extractionReasonTimeout",
  validation: "extractionReasonValidation",
  engine: "extractionReasonEngine",
  not_picked_up: "extractionReasonNotPickedUp",
  too_long: "extractionReasonTooLong",
  world_too_large: "extractionReasonWorldTooLarge",
  stopped: "extractionReasonStopped",
  other: "extractionReasonOther",
};
const SCOPES: Record<ExtractionMissing["scope"], MessageKey> = {
  chapter: "extractionMissingChapter",
  from: "extractionMissingFrom",
  range: "extractionMissingRange",
  note: "extractionMissingNote",
};
// Two lines of a phone for the title, one for the place it starts at.
const TITLE_CHARS = 60;
const START_CHARS = 40;

/** At most `max` characters, up to a whole word where there is one. */
function shortened(text: string, max: number): string {
  const characters = [...text];
  if (characters.length <= max) return text;
  const head = characters.slice(0, max).join("");
  const word = head.lastIndexOf(" ");
  return (word > max / 2 ? head.slice(0, word) : head).trimEnd();
}

function line(item: ExtractionMissing, t: Translate): string {
  const title = shortened(item.chapterTitle, TITLE_CHARS);
  const words = {
    title: title === item.chapterTitle ? title : `${title} …`,
    start: shortened(item.startsWith ?? "", START_CHARS),
  };
  // The author's words go in last and in one pass: nothing in them is read as a placeholder.
  return t(SCOPES[item.scope], { reason: t(REASONS[item.reason]) }).replace(
    /\{(title|start)\}/g,
    (_, name: keyof typeof words) => words[name],
  );
}

/**
 * What a world extraction did not read, above its proposals (T-416). It cannot be dismissed: the
 * proposals below are only as complete as it says, also after a reload.
 */
export function ExtractionMissingNotice({ reply }: { reply: AssistantReply }) {
  const { t } = useI18n();
  if (reply.extraction?.complete !== false) return null;
  const { missing = [], missingUnreadable } = reply.extraction;
  const unknown = missing.length === 0 || missingUnreadable;
  const chapters = new Set(missing.map((item) => item.chapterId));
  return (
    <Alert
      className="assistant-missing"
      tone="warning"
      role="status"
      title={t("extractionMissingTitle")}
    >
      {missing.length > 0 && (
        <>
          <p>{t("extractionMissingLead")}</p>
          <ul>
            {missing.map((item, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: the list of one reply never changes.
              <li key={index}>{line(item, t)}</li>
            ))}
          </ul>
        </>
      )}
      <p>
        {unknown && `${t("extractionMissingUnknown")} `}
        {missing.length > 0 && reply.proposals.length > 0 && `${t("extractionMissingRest")} `}
        {unknown
          ? t("extractionMissingAgain")
          : t(chapters.size === 1 ? "extractionMissingAgainOne" : "extractionMissingAgainMany")}
      </p>
    </Alert>
  );
}
