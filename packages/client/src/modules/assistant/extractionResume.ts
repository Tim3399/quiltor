import type { MessageKey } from "../../i18n";
import type { AssistantEntry } from "./conversationTypes";
import type { AssistantReply, ExtractionResume } from "./model";

/** What the author did with a reply, by the index of its proposals; `dismissed` is a list. */
const REVIEW = ["proposalEdits", "claimStatuses", "candidateChoices"] as const;

/** Whether this entry offers to go on: an applied proposal has changed the world it was read for. */
export function resumeOffered(entry: AssistantEntry): entry is AssistantEntry & {
  resume: NonNullable<AssistantEntry["resume"]>;
} {
  return Boolean(entry.resume) && entry.applied.length === 0;
}

/** The entry while its extraction goes on: the partial reply waits for what becomes of it. */
export function replySetAside(entry: AssistantEntry): AssistantEntry {
  if (!entry.reply) return entry;
  return { ...entry, reply: undefined, before: entry.reply };
}

/** The entry after a run that brought no reply: what was read before is there again. */
export function replyRestored(entry: AssistantEntry): AssistantEntry {
  if (!entry.before) return entry;
  return { ...entry, reply: entry.before, before: undefined };
}

/**
 * Why this answer does not take the place of the partial reply the run went on from: it brings
 * less than the author already has. Undefined when it does.
 */
export function replyRefused(
  { before }: AssistantEntry,
  reply: AssistantReply,
): MessageKey | undefined {
  if (!before) return undefined;
  if (reply.staleContext || reply.staleWorld) return "extractionResumeStale";
  const fewer = reply.proposals.length < before.proposals.length;
  return fewer && reply.extraction?.complete === false ? "extractionResumeFewer" : undefined;
}

/**
 * The author's work on the partial reply, for the proposals that stand at the same place in the
 * new one. The parts before the resumed one are taken over, so theirs do.
 */
export function reviewCarriedOver(
  entry: AssistantEntry,
  reply: AssistantReply,
): Partial<AssistantEntry> {
  if (!entry.before) return {};
  const earlier = entry.before.proposals;
  const same = (index: number) =>
    index < earlier.length &&
    JSON.stringify(earlier[index]) === JSON.stringify(reply.proposals[index]);
  const carried: Partial<AssistantEntry> = {
    before: undefined,
    dismissed: entry.dismissed?.filter(same),
  };
  for (const key of REVIEW) {
    const kept = Object.entries(entry[key] ?? {}).filter(([index]) => same(Number(index)));
    Object.assign(carried, { [key]: Object.fromEntries(kept) });
  }
  return carried;
}

/** Where a failed extraction can be gone on from, as the job API hands it over. */
export function resumeOfFailure(error: unknown): ExtractionResume | undefined {
  const params = (error as { params?: { resume?: ExtractionResume } } | null)?.params;
  return params?.resume;
}
