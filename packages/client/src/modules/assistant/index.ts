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
  ExtractionMissing,
} from "./model";
export { applyAssistantProposalsWithResult } from "./proposals";
export {
  openJob,
  readAssistantHistory,
  removeAllAssistantHistory,
  writeAssistantHistory,
} from "./historyStore";
export type { AssistantEngineWire } from "./engines/types";

export const loadAssistantDrawer = () =>
  import("./AssistantDrawer").then(({ AssistantDrawer }) => ({ default: AssistantDrawer }));
