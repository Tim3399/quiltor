// Truly generic, domain-independent UI vocabulary — not tied to any single feature area.
// Feature-specific phrasing (even if reused across features) belongs in shared.ts instead.
export const common = {
  ready: "Bereit",
  name: "Name",
  unknown: "Unbekannt",
  untitled: "Ohne Titel",
  quotedText: "„{text}“",
  toolbarMoreActions: "Weitere Aktionen",
  loading: "Lade …",
  cut: "Ausschneiden",
  copy: "Kopieren",
  clipboardRefused:
    "Die Zwischenablage hat den Text nicht angenommen — nichts wurde ausgeschnitten.",
  copyFailed: "Kopieren war nicht möglich. Markiere den Text und kopiere ihn von Hand.",
  errorUnauthorized: "Bitte melde dich an, um fortzufahren.",
  errorForbidden: "Du darfst diese Aktion nicht ausführen.",
  errorNotFound: "Der angeforderte Inhalt wurde nicht gefunden.",
  errorConflict:
    "Die gespeicherte Fassung hat sich geändert. Bewahre deinen Entwurf auf und vergleiche ihn mit der gespeicherten Fassung.",
  errorInvalidRequest: "Die Anfrage ist ungültig.",
  errorRevisionRequired:
    "Dein Text wurde nicht gespeichert, weil unklar ist, welche Fassung er ersetzen soll. Rette ihn mit „Entwurf retten“ und lade danach die Seite neu.",
  errorInvalidResponse: "Quiltor hat eine ungültige Antwort erhalten.",
  errorUnreachable:
    "Quiltor ist gerade nicht erreichbar. Prüfe deine Verbindung und versuche es erneut.",
  errorUnavailable: "Quiltor ist vorübergehend nicht erreichbar. Versuche es gleich erneut.",
  errorStorageReadOnly:
    "Speicher ist schreibgeschützt. Rette den Entwurf, prüfe die Schreibrechte und versuche es erneut.",
  errorStorageFull:
    "Nicht genug Speicherplatz. Rette den Entwurf, schaffe Platz und versuche es erneut.",
  errorStorageLocked:
    "Das Projekt ist gerade für Schreibzugriffe gesperrt. Dein Entwurf bleibt erhalten. Versuche es erneut oder rette den Entwurf.",
  worldPickerStorageLocked:
    "Die Welt ist gerade von einem anderen Programm gesperrt. Versuche es gleich noch einmal.",
  errorStorageUnavailable:
    "Quiltor kann gerade nicht auf seine Dateien zugreifen. Versuche es gleich erneut.",
  errorStorageSchemaNewer:
    "Diese Daten stammen aus einer neueren Quiltor-Version. Aktualisiere Quiltor und versuche es erneut. Dein aktueller Stand bleibt unverändert.",
  errorServerStorageLow:
    "Auf diesem Server kann gerade nichts Neues angelegt werden, weil der Speicherplatz knapp ist. Deine Welten kannst du weiter bearbeiten und speichern. Versuche es später noch einmal.",
  errorPdfRenderBusy:
    "Gerade entstehen zu viele Buch-PDFs. Versuche es in einer Minute noch einmal.",
  errorHistoryComparisonUnavailable:
    "Hiermit lässt sich nichts mehr vergleichen: Die Versionen davor gibt es nicht mehr. Diese Version selbst ist vollständig.",
  errorHistoryComparisonBusy:
    "Gerade laufen noch andere Vergleiche. Versuche es gleich noch einmal.",
  fileSaveDialogFailed: "Der Speichern-Dialog ließ sich nicht öffnen. Versuche es erneut.",
  fileSaveWriteFailed:
    "Die Datei konnte nicht geschrieben werden. Prüfe Speicherplatz und Schreibrechte und versuche es erneut.",
  fileSaveNotConnected:
    "Das Fenster hat keine Verbindung zum Programm. Es wurde keine Datei gespeichert. Starte Quiltor neu und versuche es noch einmal.",
  fileSaveNotReady: "Die Desktop-App ist noch nicht bereit. Versuche es gleich erneut.",
  fileSaveUnavailable: "Speichern ist in dieser Fassung der Desktop-App nicht verfügbar.",
  errorBackupPreviewFailed:
    "Die Sicherung konnte nicht für die Vorschau geöffnet werden. Sie wurde möglicherweise beschädigt.",
  errorBackupContentIntegrity:
    "Diese Version ist beschädigt und lässt sich nicht wiederherstellen. Dein aktueller Stand ist unverändert.",
  errorBackupContentUnavailable:
    "Der Inhalt dieser Version konnte nicht abgerufen werden. Dein aktueller Stand ist unverändert.",
  errorBackupConflictingRequest:
    "Diese Anfrage gehört zu einer anderen Wiederherstellung. Dein aktueller Stand ist unverändert. Lade die Seite neu und versuche es erneut.",
  errorBackupRestoreTargetChanged:
    "Die Welt wurde in der Zwischenzeit geändert, zum Beispiel in einem anderen Fenster. Dein aktueller Stand ist unverändert. Lade die Seite neu und versuche es erneut.",
  errorBackupSignOutFailed:
    "Das Abmelden hat nicht geklappt. Du bist weiterhin angemeldet. Versuche es später noch einmal.",
  errorSyncForbiddenHosted:
    "Auf diesem Server gibt es keinen Abgleich mit anderen Geräten. Deine Versionen liegen bereits auf dem Server.",
  errorWorldDamaged:
    "Die Datei dieser Welt ist beschädigt. Vorhandene Sicherungen bleiben erhalten.",
  errorWorldDamagedOpen:
    "Diese Welt ist beschädigt und lässt sich nicht öffnen. Vorhandene Sicherungen bleiben erhalten.",
  errorWorldDamagedSave:
    "Die Datei dieser Welt ist beschädigt. Lass dieses Fenster offen und rette deinen Text mit „Entwurf retten“.",
  errorWorldDamagedVersion:
    "Es wurde keine Version angelegt, weil die Datei dieser Welt beschädigt ist. Vorhandene Versionen bleiben erhalten.",
  errorWorldPreview:
    "Die Beispielwelt wird erst gesichert und abgeglichen, wenn du etwas an ihr änderst.",
  errorExampleWorldFailed: "Die Beispielwelt konnte nicht geöffnet werden.",
  errorWorldQuota:
    "Du hast die Höchstzahl an Welten oder den Speicherplatz für deine Welten erreicht. Lösche eine Welt und leere den Papierkorb („Endgültig löschen“), dann ist wieder Platz. Eine Welt im Papierkorb zählt noch mit.",
  errorPreviewQuota:
    "Es sind schon zu viele unveränderte Beispielwelten offen. Schließe eine davon, dann kannst du eine neue öffnen. Nach 24 Stunden werden sie auch von selbst entfernt.",
  errorWorldRequestClaimed:
    "Ein früherer Versuch wurde nicht abgeschlossen und blockiert diesen. Schau in der Weltauswahl nach, ob die Welt schon da ist. Wenn nicht, lade die Seite neu und versuche es noch einmal.",
  errorServerBusy: "Der Server ist gerade ausgelastet. Versuche es gleich erneut.",
  errorInstallForbiddenHosted:
    "Auf diesem Server richtet der Betreiber Erweiterungen ein. Hier lässt sich nichts nachinstallieren.",
  errorSyncTargetInvalid:
    "Diese Adresse passt nicht. Gib eine Adresse mit https:// ein, zum Beispiel https://abgleich.example.org.",
  errorUnknown: "Die Aktion konnte nicht abgeschlossen werden.",
} as const;
