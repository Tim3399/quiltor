// Truly generic, domain-independent UI vocabulary — not tied to any single feature area.
// Feature-specific phrasing (even if reused across features) belongs in shared.ts instead.
export const common = {
  ready: "Ready",
  name: "Name",
  unknown: "Unknown",
  untitled: "Untitled",
  quotedText: "“{text}”",
  toolbarMoreActions: "More actions",
  loading: "Loading …",
  cut: "Cut",
  copy: "Copy",
  clipboardRefused: "The clipboard refused the text — nothing was cut.",
  copyFailed: "The text could not be copied. Select it and copy it by hand.",
  errorUnauthorized: "Please sign in to continue.",
  errorForbidden: "You are not allowed to perform this action.",
  errorNotFound: "The requested content could not be found.",
  errorConflict:
    "The saved version changed. Preserve your draft and compare it with the saved version.",
  errorInvalidRequest: "The request is invalid.",
  errorRevisionRequired:
    "Your text was not saved because it is unclear which version it should replace. Use “Rescue draft” to save it, then reload the page.",
  errorInvalidResponse: "Quiltor received an invalid response.",
  errorUnreachable: "Quiltor can't be reached right now. Check your connection and try again.",
  errorUnavailable: "Quiltor is temporarily unavailable. Try again in a moment.",
  errorStorageReadOnly:
    "Storage is read-only. Rescue the draft, check write permissions, and try again.",
  errorStorageFull:
    "There is not enough storage space. Rescue the draft, free up space, and try again.",
  errorStorageLocked:
    "The project is currently locked for writes. Your draft is preserved. Try again or rescue the draft.",
  worldPickerStorageLocked:
    "This world is currently locked by another program. Try again in a moment.",
  errorStorageUnavailable: "Quiltor can't access its files right now. Try again in a moment.",
  errorStorageSchemaNewer:
    "This data comes from a newer version of Quiltor. Update Quiltor and try again. Your current state is unchanged.",
  errorServerStorageLow:
    "Nothing new can be added on this server right now because it is short of storage. You can go on editing and saving your worlds. Try again later.",
  errorPdfRenderBusy: "Too many book PDFs are being made right now. Try again in a minute.",
  errorHistoryComparisonUnavailable:
    "There is nothing left to compare with: the versions before this one are gone. This version itself is complete.",
  errorHistoryComparisonBusy: "Other comparisons are still running. Try again in a moment.",
  fileSaveDialogFailed: "The save dialog could not be opened. Try again.",
  fileSaveWriteFailed:
    "The file could not be written. Check storage space and write permissions, and try again.",
  fileSaveNotConnected:
    "The window has no connection to the program. No file was saved. Restart Quiltor and try again.",
  fileSaveNotReady: "The desktop app is not ready yet. Try again in a moment.",
  fileSaveUnavailable: "Saving is not available in this version of the desktop app.",
  errorBackupPreviewFailed: "The backup could not be opened for preview. It may be damaged.",
  errorBackupContentIntegrity:
    "This version is damaged and cannot be restored. Your current state is unchanged.",
  errorBackupContentUnavailable:
    "The content of this version could not be retrieved. Your current state is unchanged.",
  errorBackupConflictingRequest:
    "This request belongs to a different restore. Your current state is unchanged. Reload the page and try again.",
  errorBackupRestoreTargetChanged:
    "The world was changed in the meantime, for example in another window. Your current state is unchanged. Reload the page and try again.",
  errorBackupSignOutFailed: "Signing out did not work. You are still signed in. Try again later.",
  errorSyncForbiddenHosted:
    "This server does not sync with other devices. Your versions are already stored on the server.",
  errorWorldDamaged: "The file of this world is damaged. Existing backups are kept.",
  errorWorldDamagedOpen: "This world is damaged and can't be opened. Existing backups are kept.",
  errorWorldDamagedSave:
    "This world's file is damaged. Keep this window open and use “Rescue draft” to save your text.",
  errorWorldDamagedVersion:
    "No version was created because this world's file is damaged. Existing versions are kept.",
  errorWorldPreview:
    "The example world is only backed up and synced once you change something in it.",
  errorExampleWorldFailed: "The example world could not be opened.",
  errorWorldQuota:
    "You have reached the maximum number of worlds or the storage space for your worlds. Delete a world and empty the trash (“Delete permanently”), and there is room again. A world in the trash still counts.",
  errorPreviewQuota:
    "Too many unchanged example worlds are open. Close one of them to open a new one. They are also removed by themselves after 24 hours.",
  errorWorldRequestClaimed:
    "An earlier attempt did not finish and is blocking this one. Check the world list to see whether the world is already there. If it isn't, reload the page and try again.",
  errorServerBusy: "The server is busy right now. Try again in a moment.",
  errorInstallForbiddenHosted:
    "On this server, the operator sets up extensions. Nothing can be installed from here.",
  errorSyncTargetInvalid:
    "This address does not work. Enter an address starting with https://, for example https://sync.example.org.",
  errorUnknown: "The action could not be completed.",
} as const;
