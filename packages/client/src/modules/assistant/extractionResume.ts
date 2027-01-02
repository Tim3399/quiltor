import type { AssistantEntry } from "./conversationTypes";
import type { AssistantReply, ExtractionResume } from "./model";

/** Whether this entry offers to go on: an applied proposal has changed the world it was read for. */
export function resumeOffered(entry: AssistantEntry): entry is AssistantEntry & {
  resume: NonNullable<AssistantEntry["resume"]>;
} {
  return Boolean(entry.resume) && entry.applied.length === 0;
}

/** Whether an answer to an extraction that was sent again fits the world no more (D-838). */
export function isOutdated(entry: AssistantEntry, reply: AssistantReply): boolean {
  if (entry.mode !== "world_extraction" || !(entry.follows || entry.resume)) return false;
  return Boolean(reply.staleContext || reply.staleWorld);
}

/**
 * Where to go on after an outdated answer: from its own parts, else from those it went on from.
 * Nowhere once the world is another one, for the parts were read with it as it was.
 */
export function resumeAfterOutdated(
  entry: AssistantEntry,
  reply: AssistantReply,
  own: AssistantEntry["resume"],
): AssistantEntry["resume"] {
  const worldChanged = reply.staleWorld || reply.staleContext?.changedDocuments.includes("figures");
  return worldChanged ? undefined : (own ?? entry.resume);
}

/** Where a failed extraction can be gone on from, as the job API hands it over. */
export function resumeOfFailure(error: unknown): ExtractionResume | undefined {
  const params = (error as { params?: { resume?: ExtractionResume } } | null)?.params;
  return params?.resume;
}
