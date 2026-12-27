import { StepForward } from "lucide-react";
import { useState } from "react";
import { Alert, Button, Disclosure } from "../../design";
import { type MessageKey, type Translate, useI18n } from "../../i18n";
import type { AssistantReply, ExtractionMissing } from "./model";
import "./ExtractionMissingNotice.css";

const REASONS: Record<ExtractionMissing["reason"], MessageKey> = {
  timeout: "extractionReasonTimeout",
  validation: "extractionReasonValidation",
  engine: "extractionReasonEngine",
  not_picked_up: "extractionReasonNotPickedUp",
  too_long: "extractionReasonTooLong",
  context_too_large: "extractionReasonContextTooLarge",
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
const LINES = 5;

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

/** What the author can do about it. */
function advice(missing: ExtractionMissing[], t: Translate, part: number | undefined): string {
  if (!missing.length)
    return part ? t("extractionResumeHint", { part }) : t("extractionMissingUnknown");
  // The same start ends the same way (F-416-11): a chapter over the part limit has to be split,
  // a call over the window of the AI needs another AI (T-456).
  const tooLong = missing.some((item) => item.reason === "too_long");
  const tooMuch = missing.some((item) => item.reason === "context_too_large");
  const others = missing.some(
    (item) => item.reason !== "too_long" && item.reason !== "context_too_large",
  );
  const chapters = new Set(missing.map((item) => item.chapterId));
  const sentences: MessageKey[] = [];
  if (others && !part)
    sentences.push(
      chapters.size === 1 ? "extractionMissingAgainOne" : "extractionMissingAgainMany",
    );
  if (tooLong) sentences.push(others ? "extractionMissingSomeNoRestart" : "extractionMissingSplit");
  if (tooMuch)
    sentences.push(others || tooLong ? "extractionMissingSomeTooMuch" : "extractionMissingOtherAi");
  const goOn = others && part ? [t("extractionResumeHint", { part })] : [];
  return [...goOn, ...sentences.map((key) => t(key))].join(" ");
}

/**
 * Announces the notice. It stands in the page before the reply arrives: a live region that comes
 * together with its text is often not read. A reply of an earlier visit is not announced.
 */
export function ExtractionMissingAnnouncement({ reply }: { reply: AssistantReply | undefined }) {
  const { t } = useI18n();
  const [waited] = useState(!reply);
  return (
    <p className="sr-only" role="status">
      {waited && reply?.extraction?.complete === false && t("extractionMissingTitle")}
    </p>
  );
}

/** Goes on from the finished parts instead of starting anew (T-346). */
export function ResumeButton({
  part,
  disabled,
  tone,
  onResume,
}: {
  part: number;
  disabled: boolean;
  tone?: "danger";
  onResume: () => void;
}) {
  const { t } = useI18n();
  return (
    <Button
      appearance="ghost"
      tone={tone}
      size="compact"
      labelOverflow="wrap"
      disabled={disabled}
      icon={<StepForward />}
      onClick={onResume}
    >
      {t("extractionResume", { part })}
    </Button>
  );
}

/**
 * What a world extraction did not read, above its proposals (T-416). It cannot be dismissed: the
 * proposals below are only as complete as it says, also after a reload.
 */
export function ExtractionMissingNotice({
  reply,
  resume,
  followed = false,
}: {
  reply: AssistantReply;
  /** It was asked again: what to do about the rest is said in the entry below. */
  followed?: boolean;
  /** `atError`: the button stands at the error above, and the words here still name it. */
  resume?: { part: number; disabled: boolean; atError?: boolean; onResume: () => void };
}) {
  const { t } = useI18n();
  if (reply.extraction?.complete !== false) return null;
  const missing = reply.extraction.missing ?? [];
  const button = resume && !resume.atError && (
    <ResumeButton part={resume.part} disabled={resume.disabled} onResume={resume.onResume} />
  );
  const list = (items: ExtractionMissing[]) => (
    <ul>
      {items.map((item, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the list of one reply never changes.
        <li key={index}>{line(item, t)}</li>
      ))}
    </ul>
  );
  const more = missing.length - LINES;
  return (
    // The announcement says it; here it is only to be read.
    <Alert
      className="assistant-missing"
      tone="warning"
      role="status"
      aria-live="off"
      title={t("extractionMissingTitle")}
      action={button}
    >
      {missing.length > 0 && (
        <>
          <p>{t("extractionMissingLead")}</p>
          {list(missing.slice(0, LINES))}
          {more > 0 && (
            <Disclosure
              className="assistant-missing-more"
              summary={t("extractionMissingMore", { count: more })}
            >
              {list(missing.slice(LINES))}
            </Disclosure>
          )}
        </>
      )}
      {(reply.proposals.length > 0 || !followed) && (
        <p>
          {reply.proposals.length > 0 && `${t("extractionMissingRest")} `}
          {!followed && advice(missing, t, resume?.part)}
        </p>
      )}
    </Alert>
  );
}
