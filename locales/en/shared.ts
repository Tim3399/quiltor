// Wording shared by more than one area. Generic nouns and states live in common.ts, generic
// action verbs in menus.ts. Anything only one area needs stays in its own feature file -- only
// what would otherwise be maintained twice belongs here.
export const shared = {
  gettingStartedTitle: "Getting started",
  gettingStartedIntro: "Four ways to continue working on your project right away.",
  gettingStartedWrite: "Write",
  gettingStartedWriteHelp:
    "Open the current chapter. If none exists yet, you can create one in the manuscript.",
  gettingStartedWriteAction: "Start writing",
  gettingStartedBringManuscript: "Bring in a manuscript",
  gettingStartedBringManuscriptHelp:
    "Create a chapter and safely paste existing text. Import a complete .quiltor project with “Import” in project selection.",
  gettingStartedBringManuscriptAction: "Open manuscript",
  gettingStartedFindFigure: "Look up a character",
  gettingStartedFindFigureHelp:
    "Shared search finds chapters, characters, places, timeline moments, and storyboards.",
  gettingStartedFindFigureAction: "Open search",
  gettingStartedPrepareWorld: "Prepare world knowledge",
  gettingStartedPrepareWorldHelp:
    "Open the assistant and review the visible chapter scope before sending.",
  gettingStartedPrepareWorldAction: "Open assistant",
  projectImportTitle: "Import Quiltor project",
  projectImportIntro:
    "Choose a Quiltor project file. Its contents will be checked and shown before import.",
  projectArchiveFile: "Project file",
  projectPreviewLoading: "Checking project file …",
  projectPreviewTitle: "Project file contents",
  projectCountChapters: "Total chapters",
  projectCountBookChapters: "Chapters in the book",
  projectCountSetAside: "Set-aside chapters",
  projectCountTrash: "Chapters in trash",
  projectCountFigures: "Characters and world elements",
  projectCountStoryboards: "Storyboards",
  projectCountImages: "Images",
  projectIncludesTrash: "Set-aside chapters and trash are included.",
  projectExcludesHistory: "Version history and backups are not included.",
  projectImportCreatesNew:
    "Import creates a new project. The current project will not be replaced.",
  projectImportAction: "Import as new project",
  projectImporting: "Importing project …",
  projectImportOpenAction: "Open imported project",
  projectImportOpenFailed:
    "The project was imported but could not be opened yet. Try opening it again.",
  importChoiceButton: "Import",
  importChoiceTitle: "What do you want to import?",
  importChoiceManuscript: "Manuscript",
  importChoiceManuscriptHelp: "Word, Markdown or text as a new project",
  importChoiceProject: "Project",
  importChoiceProjectHelp: "Quiltor export with everything, as a copy",
  projectTransferTooLarge: "The project file is larger than 64 MiB.",
  projectExportTitle: "Export Quiltor project",
  projectExportIntro: "Exports the complete project as a transferable Quiltor project file.",
  projectExportAction: "Save project file",
  projectExporting: "Exporting project …",
  projectExportButton: "Export project",
  projectExportFailed: "The project file could not be saved.",
  errorProjectTransferInvalidArchive:
    "The project file is invalid or damaged. Nothing was imported.",
  errorProjectTransferUnsupportedVersion:
    "This project file comes from an unsupported version of Quiltor.",
  errorProjectTransferLimitExceeded: "The project file exceeds the allowed size.",
  errorProjectTransferInvalidAsset: "The project file contains an invalid image or file asset.",
  errorProjectTransferPublicationFailed:
    "The new project could not be published. The existing project remains unchanged.",
  backupMirrorFailed:
    "Saved locally. The additional readable mirror file could not be updated. Check storage space and write permissions.",
  closeDialog: "Close dialog",
  themeChoice: "Theme",
  themeSystem: "System",
  themeLight: "Light",
  themeDark: "Dark",
  // Holding now guards only the two actions that cannot be taken back. The copy therefore no longer
  // names a number of seconds: the progress bar shows the short duration, and any number would have
  // been rounded up or down anyway at one and a half seconds.
  holdAriaLabel: "{label} – press and hold to confirm",
  // The space before the dot does not break: on two lines the dot stays with the action.
  holdToConfirm: "{label}\u00a0· press and hold",
  keepHolding: "Keep holding …",
  undoHint: "Can be undone with {shortcut}.",
  keyControl: "Ctrl",
  partMissingTitle: "“{name}” can't be opened right now",
  partMissingHelp:
    "Its files did not arrive: the connection is down, or Quiltor has been updated in the meantime. Your text is still here. If trying again does not help, reload the page.",
  partMissingReload: "Reload page",
  keyShift: "Shift",
  unsaved: "Unsaved",
  saving: "Saving …",
  saved: "Saved",
  savedAgo: "Saved · {ago}",
  notSaved: "Not saved",
  saveFailed: "Save failed",
  saveErrorId: "Error ID: {id}",
  saveSessionEnded: "Your sign-in has expired. Sign in again in a new tab; your text stays here.",
  saveSessionEndedNotKept:
    "Your session has ended. Sign in again in a new tab and keep this window open, or your latest changes may be lost.",
  saveSessionEndedInPlace: "Your sign-in has expired. Sign in again; your text stays here.",
  saveSessionEndedNotKeptInPlace:
    "Your session has ended. Sign in again and keep this window open, or your latest changes may be lost.",
  saveUnreachable:
    "No connection to Quiltor. Your latest changes are kept as a draft in this browser.",
  saveSlow: "Quiltor is responding slowly. Your text is kept as a draft in this browser.",
  saveSlowNotKept: "Quiltor is responding slowly. Keep this window open until your text is saved.",
  saveUnreachableNotKept:
    "No connection to Quiltor. Keep this window open, or your latest changes may be lost.",
  saveInvalid: "Quiltor can't save this state because it contains an invalid value.",
  saveInvalidKept:
    "Quiltor can't save this state because it contains an invalid value. Your latest changes are kept as a draft in this browser. Undo the change after which saving stopped working, or use “Rescue draft” to save your text.",
  saveInvalidNotKept:
    "Quiltor can't save this state because it contains an invalid value. Keep this window open. Undo the change after which saving stopped working, or use “Rescue draft” to save your text.",
  exitWorldSaveFailed:
    "The world stays open because saving didn't work. Try again or rescue your draft.",
  exitWorldUnsaved:
    "The world stays open because not everything is saved yet. Try again in a moment.",
  logoutSaveFailed:
    "You can't log out yet because saving didn't work. Try again or rescue your draft.",
  logoutSaveFailedDraftKept: "A draft stays in this browser until you have been able to log out.",
  loggedOutUnsaved:
    "You are signed out, but your latest text has not been saved yet. Rescue your draft or sign in again in a new tab.",
  logoutFailed:
    "Logging out didn't work, so you are probably still logged in. Check your connection and try again.",
  saveSignInNewTab: "Sign in in a new tab",
  saveSignInAgain: "Sign in again",
  draftOfferTitle: "Unsaved draft found",
  draftOfferBody:
    "There is a draft from {time} on this device that may not have been saved. Affected: {items}.",
  draftOfferExpired: "This draft has expired. Closing it deletes it.",
  draftOfferUnreadable:
    "This draft can't be restored because it contains something this version of Quiltor can't save. You can download it.",
  draftNoSpace:
    "Your latest changes no longer fit in this browser as a draft. Keep this window open, or they may be lost.",
  draftNoSpaceOthers: "Older drafts are taking up space.",
  draftNoSpaceManage: "View drafts",
  draftSpaceFreed: "Your latest changes are now kept as a draft in this browser.",
  draftListTitle: "Drafts in this browser",
  draftListBody:
    "Download a draft or delete it to make room. A draft is offered again the next time you open its world.",
  draftsWithoutWorldTitle: "There is still unsaved text here",
  draftsWithoutWorldOne:
    "One draft belongs to a world that isn't there right now. Download it to keep it. It will be deleted from this browser on {date}.",
  draftsWithoutWorldMany:
    "{n} drafts belong to worlds that aren't there right now. Download them to keep them. The oldest will be deleted from this browser on {date}.",
  draftExpiring:
    "A draft for “{world}” will be deleted from this browser on {date}. Open the world and Quiltor will offer it to you.",
  draftExpired:
    "A draft for “{world}” is older than 30 days. Open the world and Quiltor will offer it to you one last time.",
  draftExpiringTrashed:
    "A draft for “{world}” will be deleted from this browser on {date}. The world is in the trash. Restore it and open it, and Quiltor will offer you the draft.",
  draftsExpiring:
    "{n} drafts are still in this browser. The oldest will be deleted on {date}. Open its world and Quiltor will offer you the draft.",
  draftsExpiringTrashed: "If it is in the trash, restore it first.",
  draftsExpiringGone: "If it is no longer there, download the draft.",
  draftsWithoutWorldListOne:
    "The world of this draft isn't there right now. Download it to keep it. It will be deleted from this browser on {date}.",
  draftsWithoutWorldOneNoDate:
    "One draft belongs to a world that isn't there right now. Download it to keep it.",
  draftsWithoutWorldManyNoDate:
    "{n} drafts belong to worlds that aren't there right now. Download them to keep them.",
  draftsWithoutWorldListOneNoDate:
    "The world of this draft isn't there right now. Download it to keep it.",
  draftsSomeWithoutWorldListNoDate:
    "Some worlds of these drafts aren't there right now. Download what you want to keep.",
  draftsWithoutWorldListManyNoDate:
    "The worlds of these drafts aren't there right now. Download what you want to keep.",
  draftsSomeWithoutWorldList:
    "Some worlds of these drafts aren't there right now. Download what you want to keep. The oldest draft will be deleted from this browser on {date}.",
  draftsWithoutWorldListMany:
    "The worlds of these drafts aren't there right now. Download what you want to keep. The oldest draft will be deleted from this browser on {date}.",
  draftListItem: "{family} in “{world}”, {time}",
  draftListItemUnknownWorld: "{family} in an unknown world, {time}",
  draftListDownload: "Download draft",
  draftListDelete: "Delete draft",
  draftListDeleteConfirm: "This draft will be deleted from this browser. This can't be undone.",
  draftOfferMore: "and {n} more",
  draftOfferAdopt: "Adopt draft",
  draftAdoptUnclear:
    "Quiltor isn't answering. It is unclear whether your draft was restored. You can close this and keep writing. The draft stays in this browser. If Quiltor has already saved it, you compare both versions the next time you save.",
  draftAdoptedLate:
    "Quiltor has saved your draft in the meantime. This page still shows your text without it. Reload the page to see it. If you kept writing, you compare both versions the next time you save.",
  restoreOutcomeUnknown:
    "Quiltor got no confirmation. It is unclear whether the restore took place, and it may still be running.",
  syncOutcomeUnknown:
    "Quiltor got no confirmation. It is unclear whether the sync took place, and it may still be running.",
  outcomeUnchanged: "When last checked ({time}), the saved state was unchanged.",
  outcomeChanged:
    "The saved state has changed. You still see the old one here. Load the new one before you continue writing.",
  outcomeLoad: "Load new state",
  outcomeChangedUnsaved:
    "The saved state has changed. Your changes here are not saved yet and stay in place. Compare both versions.",
  outcomeCheckFailed: "The saved state could not be checked just now.",
  outcomeCheck: "Check saved state",
  outcomeCompare: "Compare versions",
  outcomeLoaded: "New state loaded.",
  outcomeLoadFailed: "The new state could not be loaded just now. Try again in a moment.",
  outcomeFieldUnfinished: "Finish your input in this field first.",
  draftOfferDiscard: "Discard draft",
  draftFamilyManuscript: "Manuscript",
  draftFamilyFigures: "Figures and places",
  draftFamilyStoryboards: "Storyboards",
  saveUnboundWorld: "Not saved: this change belongs to a world that is no longer open.",
  recoveryOpen: "Rescue draft",
  recoveryTitle: "Rescue unsaved draft",
  recoveryDescription:
    "Saving failed. Preserve the current draft before leaving the page or comparing saved versions.",
  worldDamagedBar:
    "This world's file is damaged. Quiltor makes no new backups so that the existing ones are kept.",
  worldDamagedDownload: "Download your text now.",
  worldTextDownload: "Download text",
  worldTextTitle: "Download this world's text",
  recoveryCopyManuscript: "Copy manuscript text",
  recoveryDownloadManuscript: "Download manuscript text",
  recoveryDownloadAll: "Download document data as JSON",
  recoveryJsonScope:
    "The JSON file contains the manuscript, notes, story world, and storyboards. Images and history are not included.",
  recoveryCopying: "Copying …",
  recoveryDownloading: "Downloading …",
  recoveryCopySucceeded: "The current manuscript text was copied.",
  recoveryDownloadSucceeded: "The current draft was downloaded.",
  recoveryExportFailed: "Export failed. Your draft remains open and can be exported again.",
  recoveryKeepEditing:
    "Copying or downloading does not change the draft. You can keep writing or retry saving afterwards.",
  recoveryDraftChanged:
    "The draft changed during comparison. Download both versions again before deciding.",
  recoveryConflictTitle: "Compare conflict",
  recoveryConflictDescription:
    "Compare your draft with the saved version. Quiltor does not merge the changes automatically.",
  recoveryCompare: "Compare with saved version",
  recoveryRefreshComparison: "Refresh comparison",
  recoveryComparing: "Loading comparison …",
  recoveryComparisonFailed: "The saved version could not be loaded.",
  recoveryOwnVersion: "My draft",
  recoveryPersistedVersion: "Saved version",
  recoveryEmptyManuscript: "No manuscript text",
  recoveryOwnPlanning: "My planning",
  recoveryPersistedPlanning: "Saved planning",
  recoveryWorldElements: "Story-world elements",
  recoveryWorldRelationships: "Relationships",
  recoveryStoryboardBoards: "Storyboards",
  recoveryStoryboardCards: "Cards",
  recoveryDownloadBoth: "Download both versions as JSON",
  recoveryBothSaved: "Both versions were downloaded. You can now choose.",
  recoveryDecisionGuard:
    "A choice becomes available only after both versions download successfully. Editing the draft locks it again.",
  recoveryDecisionFamily: "This choice affects: {family}.",
  recoveryFamilyManuscript: "manuscript",
  recoveryFamilyWorld: "story world and figures",
  recoveryFamilyStoryboard: "storyboard",
  recoveryInspectPlanning: "Show all planning data",
  recoveryKeepLocal: "Save my draft as a new version",
  recoveryLoadPersisted: "Use saved version",
  recoveryResolving: "Resolving conflict …",
  recoveryResolutionFailed: "The conflict could not be resolved. Both versions remain available.",
  // Raised when an export never reaches its destination -- practically never in the browser, and in
  // the desktop app whenever the native save bridge could not write the file.
  exportFailed: "The export could not be saved.",
  timeline: "Timeline",
  moment: "Moment",
  moments: "Moments",
  newMoment: "New moment",
  addMoment: "Add moment",
  deleteMoment: "Delete moment",
  relationship: "Relationship",
  relationships: "Relationships",
  directed: "Directed",
  undirected: "Undirected",
  reverseDirection: "Reverse direction",
  edgeLineStyle: "Line style",
  edgeLineSolid: "Solid",
  edgeLineDashed: "Dashed",
  edgeLineDotted: "Dotted",
  edgeColor: "Edge color",
  edgeColorAuto: "Automatic (by direction)",
  edgeColorInk: "Ink",
  edgeColorGold: "Gold",
  edgeColorRose: "Rose",
  edgeColorMoss: "Moss",
  edgeColorBlue: "Blue",
  newPlace: "New place",
  copyName: "{name} – copy",
  removeDeathMarker: "Remove death marker",
  optionalDate: "Date (optional)",
  optionalNote: "Note (optional)",
  noteFocusOpen: "Open note in focus mode",
  noteFocusTitle: "Note · {context}",
  noteFocusClose: "Back to {context}",
  noteFocusEditor: "Note for {context}",
  noteReferencePicker: "Choose reference",
  noteReferenceNoResults: "No matching reference",
  noteReferenceUnavailable: "“{title}” — target unavailable",
  noteReferenceLinks: "Linked references",
  noteFormatting: "Format note",
  noteBold: "Bold",
  noteItalic: "Italic",
  noteHeading: "Heading",
  noteHeading1: "Heading 1",
  noteHeading2: "Heading 2",
  noteHeading3: "Heading 3",
  searchTerm: "Search term",
  // Counters carry the whole phrase so components never concatenate number and word themselves
  // -- otherwise English lower-casing is not controllable from the catalog.
  nWords: "{n} {n|word|words}",
  nWordsTotal: "{n} {n|word|words} in total",
  nChapters: "{n} {n|chapter|chapters}",
  nStandardPages: "{n} {n|standard page|standard pages}",
  nElements: "{n} {n|element|elements}",
  nRelationships: "{n} {n|relationship|relationships}",
  nMoments: "{n} {n|moment|moments}",
  nChanges: "{n} {n|change|changes}",
} as const;
