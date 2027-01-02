// Die Wahl der KI-Engine im Assistenten (T-61). Teil 7 hat die Texte der KI im Browser, T-264 ergänzt die des eigenen Schlüssels.
export const assistantClientAi = {
  assistantEngineLabel: "KI-Engine",
  assistantEngineServer: "Server-KI",
  // Ohne Identität rechnet das Server-Modell auf dem Rechner der Autorin (T-275).
  assistantEngineLocal: "Auf diesem Rechner",
  assistantEngineServerLocked: "Die Server-KI steht nur mit Premium-Berechtigung zur Verfügung.",
  assistantEngineBrowser: "Im Browser",
  // Kopf des Assistenten, wenn keine Engine nutzbar ist: gehostet, ohne Premium, ohne WebGPU (D-T-275-F1).
  assistantEngineNone: "Keine KI verfügbar",
  assistantEngineChecking: "Es wird noch geprüft, ob dieser Browser die KI ausführen kann.",
  assistantPreparing: "Modell wird vorbereitet",
  assistantNextStep: "Nächster Schritt",
  // Gehostet ohne WebGPU (Safari, Firefox, ältere Geräte): Die KI im Browser fehlt im Umschalter (D-T-275-F1).
  assistantEngineBrowserUnsupported:
    "Die KI im Browser braucht WebGPU, und dieser Browser bietet es nicht an. Ein aktueller Browser mit WebGPU auf einem Gerät mit Grafikchip kann es.",
  assistantEngineNeedsHttps:
    "Die KI im Browser braucht eine Verbindung über https. Rufe Quiltor über https auf, dann kann ein Browser mit WebGPU sie ausführen.",
  // WebGPU ist da, aber das Modell passt nicht auf das Gerät (T-585).
  assistantEngineBrowserTooLittleMemory:
    "Der KI im Browser steht auf diesem Gerät nicht genug Speicher zur Verfügung. Auf einem Computer mit mehr Speicher kann sie laufen.",
  // WebGPU ist da, seine Grenzen reichen der Engine aber nicht (D-585-5).
  assistantEngineBrowserGpuTooLimited:
    "Die KI im Browser braucht mehr Grafikfähigkeiten, als dieser Browser bereitstellt. In einem anderen aktuellen Browser auf diesem Gerät kann sie laufen.",
  assistantEngineOwnKey: "Eigener Schlüssel",
  errorAssistantClientJobRunning:
    "Es läuft schon ein Auftrag mit deiner eigenen KI, vielleicht in einem anderen Tab oder Browser. Ist der geschlossen, endet der Auftrag nach einigen Minuten von selbst.",
  // Hinweis am laufenden Auftrag: in einer anderen Sitzung gestartet, hier nicht fortsetzbar (T-421).
  assistantJobOtherSession:
    "Dieser Auftrag wurde in einer anderen Sitzung gestartet und kann hier nicht weiterlaufen. Brich ihn ab und starte ihn neu.",
  assistantJobRestartedTooOften:
    "Diese Anfrage wurde zu oft neu gestartet. Quiltor rechnet hier nicht weiter. Brich sie ab und stelle sie neu.",
  errorAssistantClientAiDisabled: "Auf diesem Server kann der Assistent nur die Server-KI nutzen.",
  // Fehler eines Auftrags auf der eigenen Engine (D-T-61-30). Der rohe Code der Engine erscheint nie im Gespräch.
  assistantEngineErrorModelNotLoaded:
    "Das Modell für die KI im Browser liegt noch nicht auf diesem Gerät. Lade es zuerst oben unter „KI im Browser“ herunter.",
  assistantEngineErrorUnavailable:
    "Die KI im Browser konnte nicht antworten. Versuche es noch einmal oder lade die Seite neu.",
  assistantEngineErrorGpuNotBack:
    "Die Grafikkarte ist nicht rechtzeitig zurückgekommen, die Anfrage wurde nicht beantwortet. Warte kurz und stelle sie noch einmal. Hilft das nicht, lade die Seite neu.",
  // Ein offener Auftrag, dessen Seite beim Laden oder Rechnen abgestürzt ist (T-585).
  assistantEngineErrorInterrupted:
    "Die Seite wurde unerwartet beendet, während die KI im Browser an dieser Anfrage gearbeitet hat. Quiltor hat sie nicht von selbst neu gestartet. Du kannst es erneut versuchen. Endet die Seite dabei wieder, reicht der Speicher dieses Geräts vermutlich nicht aus.",
  // Das Laden aus dem Speicher des Browsers dauert länger als die Zeit der Anfrage, oder es steht (T-576).
  assistantEngineErrorLoadNotDone:
    "Das Modell war nicht rechtzeitig geladen, die Anfrage wurde nicht beantwortet. Stelle sie noch einmal, sobald das Modell oben als geladen angezeigt wird.",
  // Nur die Zeit der Anfrage war um; das Modell bleibt geladen (T-576).
  assistantEngineErrorAnswerNotDone:
    "Die Antwort hat zu lange gedauert, die Anfrage wurde nicht beantwortet. Das Modell bleibt geladen. Stelle sie noch einmal oder verlange weniger auf einmal.",
  assistantEngineErrorLoadSilent:
    "Der Browser hat beim Laden des Modells nicht mehr reagiert, die Anfrage wurde nicht beantwortet. Stelle sie noch einmal, dann lädt Quiltor das Modell neu. Hilft das nicht, starte den Browser neu.",
  assistantEngineErrorDownloadSilent:
    "Der Download des Modells kommt nicht voran, die Anfrage wurde nicht beantwortet. Prüfe die Internetverbindung und lade das Modell oben noch einmal herunter. Fertige Teile bleiben gespeichert.",
  assistantEngineErrorGpuNoAnswer:
    "Der Browser hat nicht geantwortet, ob die Grafikkarte bereit ist, die Anfrage wurde nicht beantwortet. Lade die Seite neu und stelle sie noch einmal. Hilft das nicht, starte den Browser neu.",
  assistantEngineErrorGpuSilent:
    "Die Grafikkarte hat während der Antwort nicht mehr reagiert, die Anfrage wurde abgebrochen. Lade die Seite neu und stelle sie noch einmal. Hilft das nicht, starte den Browser neu.",
  assistantEngineErrorClientUnavailable:
    "Dieser Browser hat den Auftrag nicht übernommen. Lass den Tab mit dem Assistenten geöffnet und versuche es noch einmal.",
  assistantEngineErrorProvider:
    "Der Anbieter hat die Anfrage abgelehnt. Prüfe deinen Schlüssel und versuche es noch einmal.",
  assistantEngineErrorContextTooLarge:
    "Die Anfrage ist zu groß für das Modell im Browser. Wähle oben unter „KI-Engine“ eine andere Engine.",
  assistantErrorChapterTooLong:
    "Dieses Kapitel ist für die Auswertung zu lang. Teile es in mehrere Kapitel, zum Beispiel an Szenenwechseln, und aktualisiere die Welt dann kapitelweise.",
  assistantErrorExtractionIncomplete:
    "Das Kapitel ließ sich nicht vollständig auswerten, zum Beispiel weil die Zeit für einen Teil oder den ganzen Auftrag abgelaufen ist. Es wurde nichts übernommen.",
  assistantErrorExtractionPartFailed:
    "Von der Auswahl konnte kein Teil ausgewertet werden. Es wurde nichts übernommen. Versuche es noch einmal.",
  assistantEngineErrorUnknown: "Die eigene Engine konnte den Auftrag nicht ausführen.",
  webllmTitle: "KI im Browser",
  webllmChecking: "Prüfe, ob das Modell schon auf diesem Gerät liegt …",
  webllmAbsent:
    "Das Modell ist noch nicht auf diesem Gerät. Es ist etwa 2,5 GB groß und bleibt danach im Browser gespeichert.",
  webllmDownload: "Modell herunterladen",
  webllmLoad: "Modell laden",
  webllmDownloading: "Lade das Modell …",
  webllmCached: "Das Modell liegt auf diesem Gerät und wird beim ersten Auftrag geladen.",
  webllmReady: "Das Modell ist geladen und rechnet auf diesem Gerät.",
  webllmReadyStatus: "Im Browser · geladen",
  webllmModelActions: "Modell-Aktionen",
  webllmRemoveModel: "Modell entfernen",
  webllmRemoving: "Entferne das Modell …",
  // Nach einem GPU-Reset, solange ein Auftrag auf die Grafikkarte wartet (T-433).
  webllmWaiting:
    "Die Grafikkarte ist gerade nicht verfügbar. Quiltor wartet und macht von selbst weiter, das kann etwas mehr als zwei Minuten dauern. Du kannst die Anfrage abbrechen.",
  // Am laufenden Auftrag im Gespräch; der lange Text steht im Panel (D-390).
  webllmWaitingShort: "Wartet auf die Grafikkarte …",
  // Beim letzten Laden oder Rechnen ist die Seite abgestürzt (T-585).
  webllmInterrupted:
    "Die Seite wurde unerwartet beendet, während das Modell geladen oder gerechnet hat. Quiltor lädt es deshalb nicht von selbst neu.",
  webllmLoadSilent:
    "Der Browser hat beim Laden des Modells nicht mehr reagiert. Lade es noch einmal. Hilft das nicht, starte den Browser neu.",
  webllmDownloadSilent:
    "Der Download des Modells kommt nicht voran. Prüfe die Internetverbindung und lade es noch einmal herunter. Fertige Teile bleiben gespeichert, der Download macht dort weiter.",
  webllmRemoveSilent:
    "Das Modell ließ sich nicht entfernen, weil der Browser damit nicht fertig wurde. Prüfe die Internetverbindung und versuche es noch einmal. Hilft das nicht, starte den Browser neu.",
  webllmRemoveError: "Das Modell ließ sich nicht entfernen: {error}",
  webllmCheckError: "Ob das Modell auf diesem Gerät liegt, ließ sich nicht prüfen: {error}",
  webllmError: "Das Modell ließ sich nicht laden: {error}",
  // Ein eigener Schlüssel (T-264): Warum der Anbieter nicht geantwortet hat.
  assistantProviderErrorNotAnswering:
    "Dein KI-Anbieter hat gerade nicht geantwortet. Prüfe deine Verbindung und versuche es später noch einmal.",
  assistantProviderErrorBusy:
    "Dein KI-Anbieter nimmt gerade keine weiteren Anfragen an. Warte etwas und versuche es dann noch einmal. Bleibt es dabei, prüfe dein Guthaben beim Anbieter.",
  assistantProviderErrorBadRequest:
    "Dein KI-Anbieter konnte mit dieser Anfrage nichts anfangen. Hast du oben ein eigenes Modell eingetragen, versuche es ohne diesen Eintrag.",
  assistantProviderErrorUnknownModel:
    "Dein KI-Anbieter kennt das eingetragene Modell nicht, oder dein Konto darf es nicht nutzen. Prüfe oben den Namen des Modells.",
  assistantProviderErrorEmptyAnswer:
    "Dein KI-Anbieter hat auf diese Anfrage keinen Text geliefert. Formuliere sie anders oder versuche es noch einmal.",
  assistantProviderErrorKeyMissing:
    "Für diesen Anbieter ist kein Schlüssel mehr hinterlegt. Gib ihn oben ein und versuche es noch einmal.",
  cloudSetUp: "Eigenen Schlüssel einrichten",
  cloudStored: "{company} · Schlüssel endet auf {end}",
  cloudProvider: "KI-Anbieter",
  // Steht vor dem Feld, ohne Dialog.
  cloudNotice:
    "Der Assistent antwortet dann über {company} in den USA. Dein Browser schickt deine Fragen, den bisherigen Chat und passende Stellen aus Manuskript und Welt direkt dorthin, beim Aktualisieren der Welt die gewählten Kapitel. {company} rechnet jede Anfrage mit dir ab. Deinen Schlüssel schickt er nur an {company}, nicht an Quiltor.",
  cloudNoticeForwards:
    "OpenRouter gibt die Texte an den Betreiber des Modells weiter, der in einem anderen Land sitzen kann.",
  cloudKey: "API-Schlüssel",
  cloudKeyHint:
    "Du legst ihn in deinem Konto bei {company} an. Ein Abo für den Chat des Anbieters gilt dafür nicht.",
  cloudRemember: "Auf diesem Gerät merken",
  cloudRememberHint:
    "Ohne Haken gilt er, bis du diesen Tab schließt oder dich abmeldest. Setze den Haken nur auf einem Gerät, das du allein benutzt.",
  cloudUseKey: "Schlüssel verwenden",
  cloudKeptHere: "Der Schlüssel bleibt auf diesem Gerät gespeichert.",
  cloudKeptForTab: "Der Schlüssel gilt, bis du diesen Tab schließt oder dich abmeldest.",
  cloudForgetKey: "Schlüssel vergessen",
  cloudKeySubscription:
    "Das ist die Anmeldung eines Abos. Quiltor braucht einen API-Schlüssel, den du beim Anbieter anlegst.",
  cloudKeyOther: "Das ist ein Schlüssel von {company}. Wähle oben {company} als KI-Anbieter.",
  cloudKeyInvalid:
    "Das ist kein vollständiger API-Schlüssel. Kopiere ihn noch einmal beim Anbieter.",
  cloudModel: "Modell",
  cloudModelHint: "Bleibt das Feld leer, antwortet {model}.",
  cloudModelInvalid:
    "So heißt kein Modell. Trage den Namen so ein, wie ihn der Anbieter schreibt, zum Beispiel {model}.",
};
