export type { AssistantEngineWire } from "./engines/types";
export {
  openJob,
  readAssistantHistory,
  removeAllAssistantHistory,
  writeAssistantHistory,
} from "./historyStore";
export type {
  AssistantContextClass,
  AssistantHistoryMessage,
  AssistantJobState,
  AssistantJobStatus,
  AssistantMessageItem,
  AssistantMode,
  AssistantProposal,
  AssistantProposalEnvelope,
  AssistantReply,
  AssistantSource,
  AssistantUsage,
  AssistantUsageShare,
  ServerAiConsent,
  ExtractionMissing,
} from "./model";
export { applyAssistantProposalsWithResult } from "./proposals";

export const loadAssistantDrawer = () =>
  import("./AssistantDrawer").then(({ AssistantDrawer }) => ({ default: AssistantDrawer }));
