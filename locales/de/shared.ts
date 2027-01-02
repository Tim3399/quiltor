// Wording shared by several areas. Generic nouns and states live in common.ts; generic
// action verbs live in menus.ts. Wording needed by only one area stays in that area's file.
// Only text that would otherwise need duplicate maintenance belongs here.
export const shared = {
  gettingStartedTitle: "Erste Schritte",
  gettingStartedIntro: "Vier Wege, um direkt mit deinem Projekt weiterzuarbeiten.",
  gettingStartedWrite: "Schreiben",
  gettingStartedWriteHelp:
    "Öffne das aktuelle Kapitel. Wenn noch keines existiert, kannst du im Manuskript ein neues anlegen.",
  gettingStartedWriteAction: "Zum Schreiben",
  gettingStartedBringManuscript: "Manuskript übernehmen",
  gettingStartedBringManuscriptHelp:
    "Lege ein Kapitel an und füge vorhandenen Text sicher ein. Ein vollständiges .quiltor-Projekt importierst du in der Projektauswahl über „Importieren“.",
  gettingStartedBringManuscriptAction: "Zum Manuskript",
  gettingStartedFindFigure: "Figur nachschlagen",
  gettingStartedFindFigureHelp:
    "Die gemeinsame Suche findet Kapitel, Figuren, Orte, Zeitpunkte und Storyboards.",
  gettingStartedFindFigureAction: "Suche öffnen",
  gettingStartedPrepareWorld: "Weltwissen vorbereiten",
  gettingStartedPrepareWorldHelp:
    "Öffne den Assistenten und prüfe vor dem Senden die sichtbare Kapitelauswahl.",
  gettingStartedPrepareWorldAction: "Assistent öffnen",
  projectImportTitle: "Quiltor-Projekt importieren",
  projectImportIntro:
    "Wähle eine Quiltor-Projektdatei. Vor dem Import wird ihr Inhalt geprüft und angezeigt.",
  projectArchiveFile: "Projektdatei",
  projectPreviewLoading: "Projektdatei wird geprüft …",
  projectPreviewTitle: "Inhalt der Projektdatei",
  projectCountChapters: "Kapitel gesamt",
  projectCountBookChapters: "Kapitel im Buch",
  projectCountSetAside: "Zurückgestellte Kapitel",
  projectCountTrash: "Kapitel im Papierkorb",
  projectCountFigures: "Figuren und Weltelemente",
  projectCountStoryboards: "Storyboards",
  projectCountImages: "Bilder",
  projectIncludesTrash: "Zurückgestellte Kapitel und der Papierkorb sind enthalten.",
  projectExcludesHistory: "Versionsverlauf und Sicherungen sind nicht enthalten.",
  projectImportCreatesNew:
    "Der Import erstellt ein neues Projekt. Das aktuelle Projekt wird nicht ersetzt.",
  projectImportAction: "Als neues Projekt importieren",
  projectImporting: "Projekt wird importiert …",
  projectImportOpenAction: "Importiertes Projekt öffnen",
  projectImportOpenFailed:
    "Das Projekt wurde importiert, konnte aber noch nicht geöffnet werden. Versuche erneut, es zu öffnen.",
  importChoiceButton: "Importieren",
  importChoiceTitle: "Was möchtest du importieren?",
  importChoiceManuscript: "Manuskript",
  importChoiceManuscriptHelp: "Word, Markdown oder Text als neues Projekt",
  importChoiceProject: "Projekt",
  importChoiceProjectHelp: "Quiltor-Export mit allem, als Kopie",
  projectTransferTooLarge: "Die Projektdatei ist größer als 64 MiB.",
  projectExportTitle: "Quiltor-Projekt exportieren",
  projectExportIntro: "Exportiert das vollständige Projekt als übertragbare Quiltor-Projektdatei.",
  projectExportAction: "Projektdatei speichern",
  projectExporting: "Projekt wird exportiert …",
  projectExportButton: "Projekt exportieren",
  projectExportFailed: "Die Projektdatei konnte nicht gespeichert werden.",
  errorProjectTransferInvalidArchive:
    "Die Projektdatei ist ungültig oder beschädigt. Es wurde nichts importiert.",
  errorProjectTransferUnsupportedVersion:
    "Diese Projektdatei stammt aus einer nicht unterstützten Quiltor-Version.",
  errorProjectTransferLimitExceeded: "Die Projektdatei überschreitet die zulässige Größe.",
  errorProjectTransferInvalidAsset:
    "Die Projektdatei enthält eine ungültige Bild- oder Dateianlage.",
  errorProjectTransferPublicationFailed:
    "Das neue Projekt konnte nicht veröffentlicht werden. Das bestehende Projekt bleibt unverändert.",
  backupMirrorFailed:
    "Lokal gespeichert. Die zusätzliche lesbare Spiegeldatei konnte nicht aktualisiert werden. Prüfe Speicherplatz und Schreibrechte.",
  closeDialog: "Dialog schließen",
  themeChoice: "Darstellung",
  themeSystem: "System",
  themeLight: "Hell",
  themeDark: "Dunkel",
  // Holding guards only the two actions that cannot be undone. The copy omits a duration:
  // the progress bar shows it, and a number of seconds would have rounded the actual
  // one-and-a-half-second duration up or down.
  holdAriaLabel: "{label} – gedrückt halten zum Bestätigen",
  // The space before the dot does not break: on two lines the dot stays with the action.
  holdToConfirm: "{label}\u00a0· gedrückt halten",
  keepHolding: "Weiter halten …",
  undoHint: "Lässt sich mit {shortcut} rückgängig machen.",
  keyControl: "Strg",
  partMissingTitle: "„{name}“ lässt sich gerade nicht öffnen",
  partMissingHelp:
    "Die Dateien dafür sind nicht angekommen: Die Verbindung fehlt, oder Quiltor wurde inzwischen aktualisiert. Dein Text ist weiter da. Hilft ein neuer Versuch nicht, lade die Seite neu.",
  partMissingReload: "Seite neu laden",
  keyShift: "Umschalt",
  unsaved: "Ungespeichert",
  saving: "Speichert …",
  saved: "Gespeichert",
  savedAgo: "Gespeichert · {ago}",
  notSaved: "Nicht gespeichert",
  saveFailed: "Speichern fehlgeschlagen",
  saveErrorId: "Fehler-ID: {id}",
  saveSessionEnded:
    "Deine Anmeldung ist abgelaufen. Melde dich in einem neuen Tab an, dein Text bleibt hier erhalten.",
  saveSessionEndedNotKept:
    "Deine Anmeldung ist abgelaufen. Melde dich in einem neuen Tab an und lass dieses Fenster offen, sonst können deine letzten Änderungen verloren gehen.",
  saveSessionEndedInPlace:
    "Deine Anmeldung ist abgelaufen. Melde dich erneut an, dein Text bleibt hier erhalten.",
  saveSessionEndedNotKeptInPlace:
    "Deine Anmeldung ist abgelaufen. Melde dich erneut an und lass dieses Fenster offen, sonst können deine letzten Änderungen verloren gehen.",
  saveUnreachable:
    "Keine Verbindung zu Quiltor. Deine letzten Änderungen liegen als Entwurf in diesem Browser.",
  saveSlow: "Quiltor antwortet gerade langsam. Dein Text liegt als Entwurf in diesem Browser.",
  saveSlowNotKept:
    "Quiltor antwortet gerade langsam. Lass dieses Fenster offen, bis gespeichert ist.",
  saveUnreachableNotKept:
    "Keine Verbindung zu Quiltor. Lass dieses Fenster offen, sonst können deine letzten Änderungen verloren gehen.",
  saveInvalid: "Quiltor kann diesen Stand nicht speichern, weil er einen ungültigen Wert enthält.",
  saveInvalidKept:
    "Quiltor kann diesen Stand nicht speichern, weil er einen ungültigen Wert enthält. Deine letzten Änderungen liegen als Entwurf in diesem Browser. Mach die Änderung rückgängig, seit der das Speichern nicht mehr klappt, oder sichere deinen Text mit „Entwurf retten“.",
  saveInvalidNotKept:
    "Quiltor kann diesen Stand nicht speichern, weil er einen ungültigen Wert enthält. Lass dieses Fenster offen. Mach die Änderung rückgängig, seit der das Speichern nicht mehr klappt, oder sichere deinen Text mit „Entwurf retten“.",
  exitWorldSaveFailed:
    "Die Welt bleibt offen, weil das Speichern nicht geklappt hat. Versuche es erneut oder rette deinen Entwurf.",
  exitWorldUnsaved:
    "Die Welt bleibt offen, weil noch nicht alles gespeichert ist. Versuche es gleich erneut.",
  logoutSaveFailed:
    "Abmelden ist noch nicht möglich, weil das Speichern nicht geklappt hat. Versuche es erneut oder rette deinen Entwurf.",
  logoutSaveFailedDraftKept: "Ein Entwurf bleibt in diesem Browser, bis du dich abmelden konntest.",
  loggedOutUnsaved:
    "Du bist abgemeldet, aber dein letzter Text ist noch nicht gespeichert. Rette deinen Entwurf oder melde dich in einem neuen Tab an.",
  logoutFailed:
    "Abmelden hat nicht geklappt, du bist vermutlich noch angemeldet. Prüfe deine Verbindung und versuche es erneut.",
  saveSignInNewTab: "In neuem Tab anmelden",
  saveSignInAgain: "Erneut anmelden",
  draftOfferTitle: "Ungespeicherter Entwurf gefunden",
  draftOfferBody:
    "Auf diesem Gerät liegt ein Entwurf vom {time}, der vielleicht nicht gespeichert wurde. Betroffen: {items}.",
  draftOfferExpired: "Dieser Entwurf ist abgelaufen. Wenn du ihn schließt, wird er gelöscht.",
  draftOfferUnreadable:
    "Dieser Entwurf lässt sich nicht übernehmen, weil er etwas enthält, das diese Version von Quiltor nicht speichern kann. Du kannst ihn herunterladen.",
  draftNoSpace:
    "Deine letzten Änderungen passen nicht mehr als Entwurf in diesen Browser. Lass dieses Fenster offen, sonst können sie verloren gehen.",
  draftNoSpaceOthers: "Ältere Entwürfe belegen Platz.",
  draftNoSpaceManage: "Entwürfe ansehen",
  draftSpaceFreed: "Deine letzten Änderungen liegen jetzt als Entwurf in diesem Browser.",
  draftListTitle: "Entwürfe in diesem Browser",
  draftListBody:
    "Lade einen Entwurf herunter oder lösche ihn, um Platz zu schaffen. Beim nächsten Öffnen seiner Welt wird dir ein Entwurf wieder angeboten.",
  draftsWithoutWorldTitle: "Hier liegt noch ungespeicherter Text",
  draftsWithoutWorldOne:
    "Ein Entwurf gehört zu einer Welt, die gerade nicht da ist. Lade ihn herunter, um ihn zu behalten. Am {date} wird er aus diesem Browser gelöscht.",
  draftsWithoutWorldMany:
    "{n} Entwürfe gehören zu Welten, die gerade nicht da sind. Lade sie herunter, um sie zu behalten. Der älteste wird am {date} aus diesem Browser gelöscht.",
  draftExpiring:
    "Ein Entwurf zu „{world}“ wird am {date} aus diesem Browser gelöscht. Öffne die Welt, dann bietet Quiltor ihn dir an.",
  draftExpired:
    "Ein Entwurf zu „{world}“ ist älter als 30 Tage. Öffne die Welt, dann bietet Quiltor ihn dir ein letztes Mal an.",
  draftExpiringTrashed:
    "Ein Entwurf zu „{world}“ wird am {date} aus diesem Browser gelöscht. Die Welt liegt im Papierkorb. Stell sie wieder her und öffne sie, dann bietet Quiltor ihn dir an.",
  draftsExpiring:
    "{n} Entwürfe liegen noch in diesem Browser. Der älteste wird am {date} gelöscht. Öffne die Welt dazu, dann bietet Quiltor dir den Entwurf an.",
  draftsExpiringTrashed: "Liegt sie im Papierkorb, stell sie vorher wieder her.",
  draftsExpiringGone: "Ist sie nicht mehr da, lade den Entwurf herunter.",
  draftsWithoutWorldListOne:
    "Die Welt zu diesem Entwurf ist gerade nicht da. Lade ihn herunter, um ihn zu behalten. Am {date} wird er aus diesem Browser gelöscht.",
  draftsWithoutWorldOneNoDate:
    "Ein Entwurf gehört zu einer Welt, die gerade nicht da ist. Lade ihn herunter, um ihn zu behalten.",
  draftsWithoutWorldManyNoDate:
    "{n} Entwürfe gehören zu Welten, die gerade nicht da sind. Lade sie herunter, um sie zu behalten.",
  draftsWithoutWorldListOneNoDate:
    "Die Welt zu diesem Entwurf ist gerade nicht da. Lade ihn herunter, um ihn zu behalten.",
  draftsSomeWithoutWorldListNoDate:
    "Einige Welten zu diesen Entwürfen sind gerade nicht da. Lade herunter, was du behalten möchtest.",
  draftsWithoutWorldListManyNoDate:
    "Die Welten zu diesen Entwürfen sind gerade nicht da. Lade herunter, was du behalten möchtest.",
  draftsSomeWithoutWorldList:
    "Einige Welten zu diesen Entwürfen sind gerade nicht da. Lade herunter, was du behalten möchtest. Der älteste Entwurf wird am {date} aus diesem Browser gelöscht.",
  draftsWithoutWorldListMany:
    "Die Welten zu diesen Entwürfen sind gerade nicht da. Lade herunter, was du behalten möchtest. Der älteste Entwurf wird am {date} aus diesem Browser gelöscht.",
  draftListItem: "{family} in „{world}“, {time}",
  draftListItemUnknownWorld: "{family} in einer unbekannten Welt, {time}",
  draftListDownload: "Entwurf herunterladen",
  draftListDelete: "Entwurf löschen",
  draftListDeleteConfirm:
    "Dieser Entwurf wird aus diesem Browser gelöscht. Das lässt sich nicht rückgängig machen.",
  draftOfferMore: "und {n} weitere",
  draftOfferAdopt: "Entwurf übernehmen",
  draftAdoptUnclear:
    "Quiltor antwortet nicht. Ob dein Entwurf übernommen wurde, ist unklar. Du kannst schließen und weiterschreiben. Der Entwurf bleibt in diesem Browser. Hat Quiltor ihn schon gespeichert, vergleichst du beim nächsten Speichern beide Fassungen.",
  draftAdoptedLate:
    "Quiltor hat deinen Entwurf inzwischen gespeichert. Auf dieser Seite steht noch dein Stand ohne ihn. Lade die Seite neu, um ihn zu sehen. Hast du weitergeschrieben, vergleichst du beide Fassungen beim nächsten Speichern.",
  restoreOutcomeUnknown:
    "Quiltor hat keine Bestätigung bekommen. Es ist unklar, ob wiederhergestellt wurde, und es kann noch laufen.",
  syncOutcomeUnknown:
    "Quiltor hat keine Bestätigung bekommen. Es ist unklar, ob abgeglichen wurde, und es kann noch laufen.",
  outcomeUnchanged: "Bei der letzten Prüfung ({time}) war der gespeicherte Stand unverändert.",
  outcomeChanged:
    "Der gespeicherte Stand hat sich geändert. Hier siehst du noch den alten. Lade den neuen, bevor du weiterschreibst.",
  outcomeLoad: "Neuen Stand laden",
  outcomeChangedUnsaved:
    "Der gespeicherte Stand hat sich geändert. Deine Änderungen hier sind noch nicht gespeichert und bleiben stehen. Vergleiche beide Fassungen.",
  outcomeCheckFailed: "Der gespeicherte Stand ließ sich gerade nicht prüfen.",
  outcomeCheck: "Stand prüfen",
  outcomeCompare: "Fassungen vergleichen",
  outcomeLoaded: "Neuer Stand geladen.",
  outcomeLoadFailed: "Der neue Stand ließ sich gerade nicht laden. Versuche es gleich noch einmal.",
  outcomeFieldUnfinished: "Beende zuerst die Eingabe in diesem Feld.",
  draftOfferDiscard: "Entwurf verwerfen",
  draftFamilyManuscript: "Manuskript",
  draftFamilyFigures: "Figuren und Orte",
  draftFamilyStoryboards: "Storyboards",
  saveUnboundWorld:
    "Nicht gespeichert: Diese Änderung gehört zu einer Welt, die nicht mehr geöffnet ist.",
  recoveryOpen: "Entwurf retten",
  recoveryTitle: "Ungespeicherten Entwurf retten",
  recoveryDescription:
    "Das Speichern ist fehlgeschlagen. Sichere den aktuellen Stand, bevor du die Seite verlässt oder gespeicherte Fassungen vergleichst.",
  worldDamagedBar:
    "Die Datei dieser Welt ist beschädigt. Quiltor legt keine neuen Sicherungen an, damit die vorhandenen erhalten bleiben.",
  worldDamagedDownload: "Lade deinen Text jetzt herunter.",
  worldTextDownload: "Text herunterladen",
  worldTextTitle: "Text dieser Welt herunterladen",
  recoveryCopyManuscript: "Manuskripttext kopieren",
  recoveryDownloadManuscript: "Manuskripttext herunterladen",
  recoveryDownloadAll: "Dokumentdaten als JSON herunterladen",
  recoveryJsonScope:
    "Die JSON-Datei enthält Manuskript, Notizen, Welt und Storyboards. Bilder und Verlauf sind nicht enthalten.",
  recoveryCopying: "Kopiert …",
  recoveryDownloading: "Lädt herunter …",
  recoveryCopySucceeded: "Der aktuelle Manuskripttext wurde kopiert.",
  recoveryDownloadSucceeded: "Der aktuelle Stand wurde heruntergeladen.",
  recoveryExportFailed:
    "Die Ausgabe ist fehlgeschlagen. Dein Entwurf bleibt geöffnet und kann erneut ausgegeben werden.",
  recoveryKeepEditing:
    "Kopieren oder Herunterladen ändert den Entwurf nicht. Du kannst danach weiterschreiben oder erneut speichern.",
  recoveryDraftChanged:
    "Der Entwurf wurde während des Vergleichs geändert. Lade beide Fassungen erneut herunter, bevor du entscheidest.",
  recoveryConflictTitle: "Konflikt vergleichen",
  recoveryConflictDescription:
    "Vergleiche deinen Entwurf mit der gespeicherten Fassung. Quiltor führt die Änderungen nicht automatisch zusammen.",
  recoveryCompare: "Gespeicherte Fassung vergleichen",
  recoveryRefreshComparison: "Vergleich aktualisieren",
  recoveryComparing: "Lädt Vergleich …",
  recoveryComparisonFailed: "Die gespeicherte Fassung konnte nicht geladen werden.",
  recoveryOwnVersion: "Mein Entwurf",
  recoveryPersistedVersion: "Gespeicherte Fassung",
  recoveryEmptyManuscript: "Kein Manuskripttext",
  recoveryOwnPlanning: "Meine Planung",
  recoveryPersistedPlanning: "Gespeicherte Planung",
  recoveryWorldElements: "Weltelemente",
  recoveryWorldRelationships: "Beziehungen",
  recoveryStoryboardBoards: "Storyboards",
  recoveryStoryboardCards: "Karten",
  recoveryDownloadBoth: "Beide Fassungen als JSON herunterladen",
  recoveryBothSaved: "Beide Fassungen wurden heruntergeladen. Du kannst jetzt entscheiden.",
  recoveryDecisionGuard:
    "Die Entscheidung wird erst freigeschaltet, nachdem beide Fassungen erfolgreich heruntergeladen wurden. Änderungen am Entwurf sperren sie wieder.",
  recoveryDecisionFamily: "Diese Entscheidung betrifft: {family}.",
  recoveryFamilyManuscript: "Manuskript",
  recoveryFamilyWorld: "Welt und Figuren",
  recoveryFamilyStoryboard: "Storyboard",
  recoveryInspectPlanning: "Planungsdaten vollständig anzeigen",
  recoveryKeepLocal: "Meinen Entwurf als neue Fassung speichern",
  recoveryLoadPersisted: "Gespeicherte Fassung übernehmen",
  recoveryResolving: "Löst Konflikt …",
  recoveryResolutionFailed:
    "Der Konflikt konnte nicht aufgelöst werden. Beide Fassungen bleiben erhalten.",
  // Shown when an export does not reach its destination: rarely in the browser, but in
  // the desktop app whenever the native save bridge cannot write the file.
  exportFailed: "Der Export konnte nicht gespeichert werden.",
  timeline: "Timeline",
  moment: "Zeitpunkt",
  moments: "Zeitpunkte",
  newMoment: "Neuer Zeitpunkt",
  addMoment: "Zeitpunkt hinzufügen",
  deleteMoment: "Zeitpunkt löschen",
  relationship: "Beziehung",
  relationships: "Beziehungen",
  directed: "Gerichtet",
  undirected: "Ungerichtet",
  reverseDirection: "Richtung umkehren",
  edgeLineStyle: "Linienart",
  edgeLineSolid: "Durchgezogen",
  edgeLineDashed: "Gestrichelt",
  edgeLineDotted: "Gepunktet",
  edgeColor: "Kantenfarbe",
  edgeColorAuto: "Automatisch (nach Richtung)",
  edgeColorInk: "Tinte",
  edgeColorGold: "Gold",
  edgeColorRose: "Rosa",
  edgeColorMoss: "Moos",
  edgeColorBlue: "Blau",
  newPlace: "Neuer Ort",
  copyName: "{name} – Kopie",
  removeDeathMarker: "Todesmarkierung entfernen",
  optionalDate: "Datum (optional)",
  optionalNote: "Notiz (optional)",
  noteFocusOpen: "Notiz im Fokus öffnen",
  noteFocusTitle: "Notiz · {context}",
  noteFocusClose: "Zurück zu {context}",
  noteFocusEditor: "Notiz für {context}",
  noteReferencePicker: "Referenz auswählen",
  noteReferenceNoResults: "Keine passende Referenz",
  noteReferenceUnavailable: "„{title}“ – Ziel nicht verfügbar",
  noteReferenceLinks: "Verknüpfte Referenzen",
  noteFormatting: "Notiz formatieren",
  noteBold: "Fett",
  noteItalic: "Kursiv",
  noteHeading: "Überschrift",
  noteHeading1: "Überschrift 1",
  noteHeading2: "Überschrift 2",
  noteHeading3: "Überschrift 3",
  searchTerm: "Suchbegriff",
  // Count phrases stay together in the catalog rather than being assembled by components,
  // so each language controls the wording and capitalization.
  nWords: "{n} {n|Wort|Wörter}",
  nWordsTotal: "{n} {n|Wort|Wörter} gesamt",
  nChapters: "{n} Kapitel",
  nStandardPages: "{n} {n|Normseite|Normseiten}",
  nElements: "{n} {n|Element|Elemente}",
  nRelationships: "{n} {n|Beziehung|Beziehungen}",
  nMoments: "{n} {n|Zeitpunkt|Zeitpunkte}",
  nChanges: "{n} {n|Änderung|Änderungen}",
} as const;
