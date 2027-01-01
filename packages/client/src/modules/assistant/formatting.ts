import type { MessageKey, Translate } from "../../i18n";
import type { AssistantReply } from "./model";

/** The key of the reply, or its form for one: a proposal prepared, a chapter in the book. */
function messageKeyOf(key: MessageKey, reply: AssistantReply): MessageKey {
  if (key === "batchSummary" && reply.proposals?.length === 1) return "batchSummaryOne";
  if (key === "broadScopeMessage" && reply.messageParams?.chapterCount === 1)
    return "broadScopeMessageOne";
  return key;
}

// Deterministic replies carry translation keys and optional translated message items.
// Literal `message` remains the fallback for free-form model output.
// A partial extraction carries no key (F-416-5): a client that does not know it must show
// `message` instead of failing on the key. This one knows it by `extraction.complete`.
export function resolveAssistantMessage(reply: AssistantReply, t: Translate): string {
  const one = reply.proposals?.length === 1;
  const base = reply.messageKey
    ? t(messageKeyOf(reply.messageKey, reply), {
        ...reply.messageParams,
        ...(reply.messageItems
          ? { items: reply.messageItems.map((item) => t(item.key, item.params)).join("; ") }
          : {}),
      })
    : reply.extraction?.complete === false
      ? reply.proposals.length
        ? t(one ? "batchSummaryPartialOne" : "batchSummaryPartial", {
            proposals: reply.proposals.length,
          })
        : t("extractionPartialEmpty")
      : reply.message;
  return reply.messageNoteKey ? `${base}\n\n${t(reply.messageNoteKey)}` : base;
}

export function replyReferences(reply: AssistantReply): string[] {
  const targets = (reply.proposals || []).flatMap((proposal) => {
    if (proposal.kind === "create_element" || proposal.kind === "create_timeline_moment")
      return [proposal.tempId];
    if (proposal.kind === "update_element" || proposal.kind === "mark_deceased")
      return [proposal.elementId];
    if (proposal.kind === "set_presence")
      return [
        proposal.elementId,
        proposal.placeId,
        ...(proposal.momentId ? [proposal.momentId] : []),
      ];
    if (proposal.kind === "create_relationship")
      return [proposal.relationship.from, proposal.relationship.to];
    if (proposal.kind === "set_relationship_at_moment")
      return [proposal.relationshipId, proposal.momentId];
    return [];
  });
  return [...new Set([...(reply.sources || []).map((source) => source.id), ...targets])];
}
