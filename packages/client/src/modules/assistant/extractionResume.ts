import type { MessageKey } from "../../i18n";
import { withChosenElements } from "./candidateChoice";
import type { AssistantEntry } from "./conversationTypes";
import type { AssistantProposal, AssistantReply, ExtractionResume } from "./model";

/** Whether this entry offers to go on: an applied proposal has changed the world it was read for. */
export function resumeOffered(entry: AssistantEntry): entry is AssistantEntry & {
  resume: NonNullable<AssistantEntry["resume"]>;
} {
  return Boolean(entry.resume) && entry.applied.length === 0;
}

/** The entry while its extraction runs again: the earlier reply waits for what becomes of it. */
export function replySetAside(entry: AssistantEntry): AssistantEntry {
  if (!entry.reply) return entry;
  return { ...entry, reply: undefined, before: entry.reply };
}

/** The entry after a run that brought no reply: what was read before is there again. */
export function replyRestored(entry: AssistantEntry): AssistantEntry {
  if (!entry.before) return entry;
  return { ...entry, reply: entry.before, before: undefined };
}

/** Whether the author did something with the reply these marks belong to (D-827). */
function holdsWork(entry: AssistantEntry, reply: AssistantReply): boolean {
  return (
    entry.applied.length > 0 ||
    Boolean(entry.dismissed?.length) ||
    Object.keys(entry.proposalEdits ?? {}).length > 0 ||
    Object.keys(entry.candidateChoices ?? {}).length > 0 ||
    Object.entries(entry.claimStatuses ?? {}).some(
      ([index, status]) =>
        status !== (reply.proposalEnvelopes?.[Number(index)]?.claimStatus || "unresolved"),
    )
  );
}

/**
 * What becomes of the answer to an extraction that was sent again (D-827), whichever way it was:
 * - `replace`: it takes the place of the earlier reply, if there is one;
 * - `below`: the earlier reply stays with the author's marks, the answer gets an entry of its own;
 * - `outdated`: it fits the world no more and brings nothing, so the run counts as failed.
 */
export function placeOfAnswer(
  entry: AssistantEntry,
  reply: AssistantReply,
): "replace" | "below" | "outdated" {
  const { before } = entry;
  if ((reply.staleContext || reply.staleWorld) && (before || entry.resume)) return "outdated";
  if (!before) return "replace";
  const enough =
    reply.extraction?.complete !== false || reply.proposals.length >= before.proposals.length;
  return enough && !holdsWork(entry, before) ? "replace" : "below";
}

/** The words for an outdated answer. */
export function outdatedMessage({ before }: AssistantEntry): MessageKey {
  return before?.proposals.length ? "extractionResumeStale" : "extractionResumeStaleEmpty";
}

/** Where to go on after an outdated answer: the parts were read with the world as it was. */
export function resumeAfterOutdated(
  entry: AssistantEntry,
  reply: AssistantReply,
): AssistantEntry["resume"] {
  const worldChanged = reply.staleWorld || reply.staleContext?.changedDocuments.includes("figures");
  return worldChanged ? undefined : entry.resume;
}

/** What a proposal creates, by kind and name; undefined when it creates nothing of that sort. */
function created(proposal: AssistantProposal): { key: string; tempId: string } | undefined {
  const name =
    proposal.kind === "create_element"
      ? proposal.element.name
      : proposal.kind === "create_timeline_moment"
        ? proposal.moment.title
        : undefined;
  if (!name || !("tempId" in proposal)) return undefined;
  const plain = name.trim().replace(/\s+/g, " ").toLocaleLowerCase();
  return { key: `${proposal.kind}:${plain}`, tempId: proposal.tempId };
}

/**
 * The proposals of an answer that stands beside earlier ones, with their ids for what they create
 * under the same name. Applying it in both then makes one element, as applying checks the id.
 */
export function withEarlierIds(
  proposals: AssistantProposal[],
  earlier: AssistantProposal[][],
): AssistantProposal[] {
  const known = new Map<string, string>();
  const read = (list: AssistantProposal[], each: (key: string, tempId: string) => void) => {
    const seen = new Map<string, number>();
    for (const proposal of list) {
      const made = created(proposal);
      if (!made) continue;
      // Two of one name in one answer are two: the second is the second of the other answer.
      const count = (seen.get(made.key) ?? 0) + 1;
      seen.set(made.key, count);
      each(`${made.key}:${count}`, made.tempId);
    }
  };
  for (const list of earlier)
    read(list, (key, tempId) => {
      if (!known.has(key)) known.set(key, tempId);
    });
  const ids = new Map<string, string>();
  read(proposals, (key, tempId) => {
    const id = known.get(key);
    if (id) ids.set(tempId, id);
  });
  return proposals.map((proposal) => withChosenElements(proposal, ids));
}

/** Where a failed extraction can be gone on from, as the job API hands it over. */
export function resumeOfFailure(error: unknown): ExtractionResume | undefined {
  const params = (error as { params?: { resume?: ExtractionResume } } | null)?.params;
  return params?.resume;
}
