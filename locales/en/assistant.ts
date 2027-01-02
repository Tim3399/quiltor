// The assistant speaks in the first person throughout and never refers to itself as “Quiltor”.
export const assistant = {
  proposalApplyMissingElement:
    "Apply the required elements first. You can then retry this proposal.",
  proposalApplyMissingMoment: "Apply the required moment first. You can then retry this proposal.",
  proposalApplyMissingRelationship:
    "The required relationship is missing. Create it first or edit the proposal.",
  proposalApplyMissingPlace:
    "The required place is missing. Apply it first or choose an existing place.",
  proposalApplyInvalidRelationship:
    "A relationship needs two different elements. Edit the proposal.",
  proposalApplyRelationshipExists:
    "This relationship already exists. Review the existing relationship or edit the proposal.",
  assistantSuggestionsOnly: "suggestions only",
  assistantEngineSuggestionsOnly: "{engine} · suggestions only",
  newChat: "New chat",
  closeAssistant: "Close assistant",
  sourcesIndexed: "{n} {n|source|sources} indexed",
  sourcesScopeDescription:
    "World, manuscript, profiles, relationships, timeline, and Storyboard planning",
  localModelUnavailable: "Local model unreachable",
  retry: "Try again",
  installAssistant: "Set up now",
  assistantInstalledByOperator: "Set up by the operator",
  installingAssistant: "Setting up … {percent}%",
  installingAssistantStep: "{phase} … {percent}%",
  installingAssistantPending: "Setting up …",
  installingAssistantStepPending: "{phase} …",
  installPhaseRuntime: "Downloading the runtime",
  installPhaseModel: "Downloading the language model",
  installPhaseVerifying: "Verifying",
  installAssistantError: "Setup failed: {error}",
  installAssistantHostChanged:
    "Setup failed: the provider changed its download server. Quiltor does not use it for security reasons. Updating Quiltor fixes this.",
  assistantGreeting: "What should I record in your world?",
  assistantGreetingBody:
    "I can prepare characters and relationships, create moments, and review your world with citations.",
  findMissingFigures: "Find missing characters",
  findMissingFiguresPrompt: "Based on my existing notes, propose any missing characters.",
  checkTimeline: "Check timeline",
  checkTimelinePrompt: "Check the relationships and timeline for gaps or contradictions.",
  updateWorldFromManuscript: "Update world",
  updateWorldFromManuscriptHint:
    "Creates reviewable proposals from {scope}. The manuscript remains unchanged.",
  updateWorldFromManuscriptRequest: "Update world model from manuscript",
  worldUpdateScope: "Manuscript scope",
  currentChapterScope: "the current chapter",
  selectedChaptersScope: "the selected chapters",
  allChaptersScope: "the chapters in the book",
  requestAborted: "Request aborted.",
  assistantLeftBeforeAnswer:
    "You left the world before the answer arrived. “Try again” fetches it without asking twice.",
  assistantJobErrorTimeout:
    "The answer did not arrive in time. Try again, or ask a narrower question about fewer chapters.",
  assistantJobErrorRuntimeUnavailable:
    "The language model cannot be reached right now. Try again in a moment.",
  assistantJobErrorBusy: "The server AI is busy right now. Try again in a moment.",
  assistantJobBusyRetryAt: "From {time} at the earliest.",
  assistantJobErrorRefused:
    "The language model declined this request. Phrase it differently or choose another passage.",
  assistantJobErrorContextTooLarge:
    "That was too much text at once for the language model. Another AI may manage it. For a question in the chat, a narrower question or a new chat helps too.",
  assistantJobErrorTruncated:
    "The answer grew too long and was cut off. Ask a narrower question or choose fewer chapters.",
  assistantJobErrorValidation:
    "The language model did not give a usable answer. Try again or phrase the question differently.",
  assistantErrorUnreachable: "The server cannot be reached. Check your connection and try again.",
  assistantErrorSaveStuck:
    "Your last changes are not saved yet, so the request was not sent. Check your connection and try again.",
  // On the running job: what it waits for while it does not compute (T-585).
  assistantJobQueued:
    "Your request is waiting for other requests on this server to finish. It starts by itself. You can cancel it.",
  assistantJobUnreachable:
    "The server cannot be reached right now. Quiltor keeps trying and fetches the answer once the connection is back.",
  assistantJobErrorUnknown:
    "The request failed. Try again. If that does not help, reload the page.",
  pickChaptersIndividually: "Select chapters individually",
  readAllChaptersInParts: "Read all chapters in parts",
  readOneChapterInParts: "Read the chapter in parts",
  nProposals: "{n} {n|proposal|proposals}",
  applyAll: "Apply all",
  packageOnlyTogetherHelp:
    "This proposal belongs to an atomic package and can only be applied together with the others.",
  applied: "Applied",
  inPackage: "In package",
  apply: "Apply",
  editProposal: "Edit",
  ignoreProposal: "Ignore",
  ignoredProposal: "Ignored",
  saveProposalEdit: "Save change",
  cancelProposalEdit: "Cancel",
  useExistingElement: "Use existing entry: {name}",
  proposalEvidence: "Evidence",
  proposalResolution: "Resolution: {outcome}",
  proposalGroupElements: "Elements",
  proposalGroupUpdates: "Updates",
  proposalGroupRelationships: "Relationships",
  proposalGroupTimeline: "Timeline",
  proposalGroupPresence: "Presence",
  applyGroup: "Apply group",
  candidateChoiceLabel: "Which element is meant?",
  candidateUnchosen: "Not chosen yet",
  candidateCreateNew: "Create new",
  candidateChoiceHint:
    "The name fits several elements. Choose which one is meant; nothing is created until then.",
  candidateExistsLabel: "Already in the world",
  candidateExistsHint:
    "There is an entry with this name already. Adding to it only fills what is missing there and takes over what you changed in this proposal.",
  candidateExtend: "Add to “{name}”",
  candidateDependentHint:
    "Depends on a proposal where you still have to choose which element is meant.",
  claimStatusLabel: "Classify statement",
  claimUnresolved: "Unresolved / ambiguous",
  claimObjectiveFact: "Objective world fact",
  claimNarrator: "Narrator claim",
  claimCharacterKnows: "Character knows",
  claimCharacterBelieves: "Character believes",
  claimCharacterClaims: "Character claims",
  claimNotCanonHint:
    "This statement remains a non-objective review classification and is not applied as world fact.",
  classifyObjectiveBeforeApply:
    "Only statements classified as objective world facts can be applied to the world model.",
  proposalBefore: "Now:",
  proposalSuggested: "Proposal:",
  proposalReplace: "Replace",
  proposalTooLong: "{limit} characters at most.",
  proposalNoMoment: "no moment",
  proposalType: "Type",
  proposalNotes: "Notes",
  proposalActive: "Exists",
  proposalDeath: "Moment of death",
  proposalPositions: "Positions",
  proposalYes: "yes",
  proposalNo: "no",
  proposalCut: "Cut to {limit} characters.",
  proposalShorten: "{field}: {limit} characters at most. Please shorten it with “Edit”.",
  proposalShortenFirst: "Shorten it with “Edit” first.",
  proposalShortenAlias: "One alias: {limit} characters at most. Please shorten it with “Edit”.",
  proposalOnSuggestion: "Refers to the suggestion “{name}”, which is not applied yet.",
  proposalLeftOpen:
    "Still open: {n} {n|entry|entries}. Something else is there by now. Check {n|the card|the cards}; tick “Replace” again for what you want replaced.",
  proposalGone: "deleted",
  proposalName: "Name",
  proposalLabel: "Label",
  proposalDescription: "Description",
  proposalAliases: "Aliases, separated by commas",
  proposalTitle: "Title",
  proposalDate: "Date",
  proposalNote: "Note",
  proposalFrom: "From",
  proposalTo: "To",
  proposalElement: "Element",
  proposalPlace: "Place",
  proposalMoment: "Moment",
  proposalDirected: "Directed relationship",
  agentTraceSteps: "Trace ({n} {n|step|steps})",
  processingChapterGroups: "Reading chapters …",
  assistantSearchingWorld: "Searching your world …",
  contextNChaptersForced: "Context: chapter selection ({n})",
  contextEntireWorld: "Context: entire world",
  resetSelection: "Reset selection",
  messageToAssistantLabel: "Message to the local assistant",
  messagePlaceholder: "Create a character, change a relationship, check the timeline …",
  cancelRequest: "Cancel request",
  sendMessage: "Send message",
  manuscriptReadOnlyNote:
    "The manuscript is read-only context. Changes to it are never applied automatically.",
  newChatConfirmDescription: "The current conversation will be deleted. This cannot be undone.",
  startNewChat: "Start new chat",
  sources: "Sources",
  planningContext: "Planning",
  sourceSetAside: "Set aside",
  sourceDeleted: "Deleted",
  planningContextNotice: "Storyboard planning · non-canon",
  openPlanningSource: "Open planning source: {title}",
  createElementLabel: "Create element · {name}",
  withoutName: "Without a name",
  updateElementLabel: "Update element · {name}",
  createMomentLabel: "Create moment · {title}",
  createRelationshipLabel: "Create relationship · {from} ↔ {to}",
  updateRelationshipStateLabel: "Change relationship state · {label}",
  statusFallback: "Status",
  rearrangeElementsLabel: "Rearrange elements by theme",
  setDeathMomentLabel: "Set death moment · {name}",
  newPrefix: "New",
  defaultElementName: "New element",
  // Backend-generated deterministic reply text (see src/quiltor/modules/assistant/*.py) -- the backend
  // sends a messageKey/messageParams/messageItems triple instead of literal text so this
  // file stays the single source of truth for every language, not just LLM-authored replies.
  whichElementDoYouMean: "Which element do you mean?",
  duplicateElementExists:
    "“{name}” already exists, so I haven't proposed a duplicate element. You can extend its existing profile or relationships instead.",
  broadScopeMessage:
    "This affects all {chapterCount} chapters. A single request would get either too little context or too little room to answer. I can read the chapters part by part instead, locally an estimated {minMinutes}\u2060\u2013\u2060{maxMinutes} minutes. Pick individual chapters, or let me read all chapters in parts.",
  broadScopeMessageOne:
    "This affects your whole chapter. A single request would get either too little context or too little room to answer. I can read the chapter part by part instead, locally an estimated {minMinutes}\u2060\u2013\u2060{maxMinutes} minutes. Pick it yourself, or let me read the chapter in parts.",
  proseRefusal:
    "I don't write or complete novel prose. But I can analyse the planned scene against your world, find contradictions, sort out the characters and relationships involved, or prepare its consequences as notes.",
  unsourcedManuscriptNote:
    "Note: This manuscript-related statement is unsupported without a valid citation.",
  taskIncompleteMissing:
    "I couldn't fully prepare the task as a safe proposal yet. Missing: {items}. Nothing was applied.",
  proposalsPreparedOne: "1 change prepared as a reviewable proposal. Nothing has been applied yet.",
  proposalsPreparedMany:
    "{n} related changes prepared as a reviewable proposal. Nothing has been applied yet.",
  auditFoundIssues:
    "Structurally fully checked: {relationships} {relationships|relationship|relationships} with {relationshipStates} {relationshipStates|timed state|timed states}, {elements} {elements|element|elements}, {timelineMoments} {timelineMoments|moment|moments}, and {presenceEntries} {presenceEntries|presence entry|presence entries}. Found: {items}. Nothing was changed.",
  auditNoIssues:
    "Structurally fully checked: {relationships} {relationships|relationship|relationships} with {relationshipStates} {relationshipStates|timed state|timed states}, {elements} {elements|element|elements}, {timelineMoments} {timelineMoments|moment|moments}, and {presenceEntries} {presenceEntries|presence entry|presence entries}. No technical contradictions found. Whether direction and labelling fit the story is not checked by this; that requires evaluating concrete manuscript passages as evidence.",
  issueMissingEndpoint: "Relationship {id} has a missing endpoint",
  issueDuplicateRelationship: "Relationship {id} is structurally duplicated",
  issueMissingMoment: "Relationship {id} references a missing moment {momentId}",
  issueDuplicateMomentState: "Relationship {id} has multiple states at the same moment {momentId}",
  issuePresenceBackward:
    "{name}'s presence shows a place change, but the target date is before the start date",
  issuePresenceSameDay: "{name}'s presence shows a place change on the same day",
  issuePresenceAfterDeath:
    "{name}'s presence still shows a place at the moment “{moment}”, but the death is already at the moment “{death}”",
  issueMomentDateOrder:
    "Moment “{moment}” comes after “{previous}” in the timeline but has an earlier date in the character board",
  kindCreateElement: "new element",
  kindUpdateElement: "update element",
  kindCreateTimelineMoment: "new moment",
  kindCreateRelationship: "new relationship",
  kindSetRelationshipAtMoment: "change relationship state",
  kindMarkDeceased: "set time of death",
  kindArrangeElements: "arrange elements",
  kindSetPresence: "set presence",
  duplicateElementIssue: "duplicate element",
  duplicateMomentIssue: "duplicate moment",
  batchSummary:
    "Chapters processed: {chapters}. Prepared {proposals} proposals. Each proposal can be reviewed and applied individually.",
  batchSummaryOne:
    "Chapters processed: {chapters}. Prepared 1 proposal. Each proposal can be reviewed and applied individually.",
  chapterGroupLabel: "Reading: {titles}",
  chapterGroupPartLabel: "Reading: {titles}. Part {part} of about {parts}",
  chapterPartsDone: "{done} of about {total} {total|part|parts} done",
  batchSummaryPartial:
    "{proposals} proposals prepared, but not everything was read. What is missing is in the note. Each proposal can be reviewed and applied individually.",
  batchSummaryPartialOne:
    "1 proposal prepared, but not everything was read. What is missing is in the note. Each proposal can be reviewed and applied individually.",
  extractionPartialEmpty: "Nothing new was found in the part that was read.",
  extractionMissingTitle: "Not everything was read.",
  extractionMissingLead: "Missing:",
  extractionMissingChapter: "“{title}”, the whole chapter ({reason})",
  extractionMissingFrom: "“{title}”, from “{start} …” to the end ({reason})",
  extractionMissingRange: "“{title}”, the passage from “{start} …” ({reason})",
  extractionMissingNote: "Note on “{title}” ({reason})",
  extractionMissingMore: "and {count} more",
  extractionMissingRest: "The proposals below cover the rest.",
  extractionMissingUnknown:
    "What is missing could not be determined. Run “Update world” for your selection again.",
  extractionMissingSplit:
    "Split long chapters into shorter ones and run “Update world” for them once more.",
  extractionMissingOtherAi: "Starting again does not help here, another AI may.",
  extractionMissingSomeNoRestart:
    "That does not help with chapters that are too long. Split them into shorter ones first.",
  extractionMissingSomeTooMuch:
    "That does not help where the text was too much for the AI, but another AI may.",
  extractionMissingAgainOne:
    "To catch up on what is missing, run “Update world” for this chapter once more.",
  extractionMissingAgainMany:
    "To catch up on what is missing, run “Update world” for these chapters once more.",
  extractionResume: "Continue from part {part}",
  extractionResumeHint:
    "“Continue from part {part}” keeps what was read before it. If the chapters, the world, the AI or the language have changed, the AI starts from the beginning, as it does after an update or after 7 days.",
  extractionResumeStale:
    "While the AI was reading, something in the manuscript, the world or the storyboard was changed. The new result no longer fits.",
  extractionStandsBelow:
    "New run. The earlier proposals are above, unchanged. What you applied there, you ignore here or add to. What depends on it then belongs to the entry you already have.",
  extractionReasonTimeout: "the AI took too long",
  extractionReasonValidation: "the answer could not be read",
  extractionReasonEngine: "the AI could not be reached",
  extractionReasonNotPickedUp: "no open tab took it on",
  extractionReasonTooLong: "the chapter is too long",
  extractionReasonContextTooLarge: "too much text at once for this AI",
  extractionReasonStopped: "the update ended before that",
  extractionReasonOther: "unexpected error",
  extractionEmpty: "No new reviewable world state was found in the selected chapters.",
  errorAssistantPremiumRequired:
    "The AI assistant on this server is only available with premium access.",
  errorAssistantTooManyJobs:
    "You already have {limit} {limit|open job|open jobs}. Wait until {limit|it|one} is finished.",
  assistantConsentLabel: "Agreement to the server AI",
  assistantConsentTitle: "Before the server AI gets your texts",
  assistantConsentWhat:
    "For every request, your question, the conversation so far and the parts of your manuscript, world and storyboards selected for it go to Claude by Anthropic (contracting company in Europe: Anthropic Ireland, Limited). If you have the world updated from the manuscript, the chosen chapters go there in full.",
  assistantConsentWhere:
    "The texts are processed outside the European Union, for example in the United States.",
  assistantConsentWithout:
    "You do not have to agree: the AI in the browser works without Anthropic. It computes on your device and needs a suitable browser for that.",
  assistantConsentAgree: "I agree",
  assistantConsentUseBrowser: "Use the AI in the browser",
  assistantConsentAgreed: "Agreed on {time}: the server AI sends texts to Anthropic.",
  assistantConsentWithdraw: "Withdraw agreement",
  errorAssistantConsentRequired:
    "The server AI needs your agreement first. The question is at the top of the assistant.",
  errorAssistantConsentOutdated:
    "The notice about the server AI has changed. Reload the page and read it again.",
  errorAssistantRateLimited:
    "That was a lot of requests in a short time. Try again in {seconds} {seconds|second|seconds}.",
} as const;
