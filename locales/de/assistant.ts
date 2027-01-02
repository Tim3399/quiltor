// The assistant always speaks in the first person and never refers to itself as "Quiltor".
export const assistant = {
  proposalApplyMissingElement:
    "Übernimm zuerst die benötigten Elemente. Danach kannst du diesen Vorschlag erneut übernehmen.",
  proposalApplyMissingMoment:
    "Übernimm zuerst den benötigten Zeitpunkt. Danach kannst du diesen Vorschlag erneut übernehmen.",
  proposalApplyMissingRelationship:
    "Die benötigte Beziehung fehlt. Lege sie zuerst an oder passe den Vorschlag an.",
  proposalApplyMissingPlace:
    "Der benötigte Ort fehlt. Übernimm ihn zuerst oder wähle einen vorhandenen Ort.",
  proposalApplyInvalidRelationship:
    "Eine Beziehung benötigt zwei verschiedene Elemente. Passe den Vorschlag an.",
  proposalApplyRelationshipExists:
    "Diese Beziehung besteht bereits. Prüfe die vorhandene Beziehung oder passe den Vorschlag an.",
  assistantSuggestionsOnly: "nur Vorschläge",
  assistantEngineSuggestionsOnly: "{engine} · nur Vorschläge",
  newChat: "Neuer Chat",
  closeAssistant: "Assistent schließen",
  sourcesIndexed: "{n} {n|Quelle|Quellen} indexiert",
  sourcesScopeDescription:
    "Welt, Manuskript, Steckbriefe, Beziehungen, Timeline und Storyboard-Planung",
  localModelUnavailable: "Lokales Modell nicht erreichbar",
  retry: "Erneut versuchen",
  installAssistant: "Jetzt einrichten",
  assistantInstalledByOperator: "Wird vom Betreiber eingerichtet",
  installingAssistant: "Wird eingerichtet … {percent}%",
  installingAssistantStep: "{phase} … {percent}%",
  installingAssistantPending: "Wird eingerichtet …",
  installingAssistantStepPending: "{phase} …",
  installPhaseRuntime: "Laufzeit wird geladen",
  installPhaseModel: "Sprachmodell wird geladen",
  installPhaseVerifying: "Wird geprüft",
  installAssistantError: "Einrichtung fehlgeschlagen: {error}",
  installAssistantHostChanged:
    "Einrichtung fehlgeschlagen: Der Anbieter hat seinen Download-Server geändert. Quiltor nutzt ihn aus Sicherheitsgründen nicht. Ein Update von Quiltor behebt das.",
  assistantGreeting: "Was soll ich in der Welt nachtragen?",
  assistantGreetingBody:
    "Ich kann Figuren und Beziehungen vorbereiten, Zeitpunkte anlegen und deine Welt mit Quellenangabe auswerten.",
  findMissingFigures: "Fehlende Figuren finden",
  findMissingFiguresPrompt:
    "Lege aus meinen vorhandenen Notizen fehlende Figuren als Vorschläge an.",
  checkTimeline: "Timeline prüfen",
  checkTimelinePrompt: "Prüfe die Beziehungen und Timeline auf Lücken oder Widersprüche.",
  updateWorldFromManuscript: "Welt aktualisieren",
  updateWorldFromManuscriptHint:
    "Erstellt prüfbare Vorschläge aus {scope}. Das Manuskript bleibt unverändert.",
  updateWorldFromManuscriptRequest: "Weltmodell aus Manuskript aktualisieren",
  worldUpdateScope: "Manuskriptbereich",
  currentChapterScope: "dem aktuellen Kapitel",
  selectedChaptersScope: "den ausgewählten Kapiteln",
  allChaptersScope: "den Kapiteln im Buch",
  requestAborted: "Anfrage abgebrochen.",
  assistantLeftBeforeAnswer:
    "Du hast die Welt verlassen, bevor die Antwort da war. „Erneut versuchen“ holt sie ab, ohne die Frage doppelt zu stellen.",
  assistantJobErrorTimeout:
    "Die Antwort kam nicht rechtzeitig. Versuche es noch einmal, oder stelle eine engere Frage zu weniger Kapiteln.",
  assistantJobErrorRuntimeUnavailable:
    "Das Sprachmodell ist gerade nicht erreichbar. Versuche es gleich noch einmal.",
  assistantJobErrorBusy:
    "Die KI des Servers ist gerade ausgelastet. Versuche es gleich noch einmal.",
  assistantJobBusyRetryAt: "Frühestens ab {time}.",
  assistantJobErrorRefused:
    "Das Sprachmodell hat diese Anfrage abgelehnt. Formuliere sie anders oder wähle eine andere Textstelle.",
  assistantJobErrorContextTooLarge:
    "Das war zu viel Text auf einmal für das Sprachmodell. Eine andere KI schafft es vielleicht. Bei einer Frage im Chat hilft auch eine engere Frage oder ein neuer Chat.",
  assistantJobErrorTruncated:
    "Die Antwort wurde zu lang und brach ab. Stelle eine engere Frage oder wähle weniger Kapitel.",
  assistantJobErrorValidation:
    "Das Sprachmodell hat keine brauchbare Antwort geliefert. Versuche es noch einmal oder formuliere die Frage anders.",
  assistantErrorUnreachable:
    "Der Server ist nicht erreichbar. Prüfe deine Verbindung und versuche es noch einmal.",
  assistantErrorSaveStuck:
    "Deine letzten Änderungen sind noch nicht gespeichert, deshalb wurde die Anfrage nicht gestellt. Prüfe deine Verbindung und versuche es noch einmal.",
  // Am laufenden Auftrag: worauf er wartet, solange er nicht rechnet (T-585).
  assistantJobQueued:
    "Deine Anfrage wartet, bis andere Anfragen auf diesem Server fertig sind. Sie beginnt von selbst. Du kannst sie abbrechen.",
  assistantJobUnreachable:
    "Der Server ist gerade nicht erreichbar. Quiltor versucht es weiter und holt die Antwort, sobald die Verbindung wieder da ist.",
  assistantJobErrorUnknown:
    "Die Anfrage ist fehlgeschlagen. Versuche es noch einmal. Wenn das nicht hilft, lade die Seite neu.",
  pickChaptersIndividually: "Kapitel einzeln auswählen",
  readAllChaptersInParts: "Alle Kapitel in Teilen lesen",
  readOneChapterInParts: "Das Kapitel in Teilen lesen",
  nProposals: "{n} {n|Vorschlag|Vorschläge}",
  applyAll: "Alle übernehmen",
  packageOnlyTogetherHelp:
    "Dieser Vorschlag gehört zu einem atomaren Paket und wird nur gemeinsam übernommen.",
  applied: "Übernommen",
  inPackage: "Im Paket",
  apply: "Übernehmen",
  editProposal: "Bearbeiten",
  ignoreProposal: "Ignorieren",
  ignoredProposal: "Ignoriert",
  saveProposalEdit: "Änderung speichern",
  cancelProposalEdit: "Abbrechen",
  useExistingElement: "Vorhandenen Eintrag verwenden: {name}",
  proposalEvidence: "Belege",
  proposalResolution: "Auflösung: {outcome}",
  proposalGroupElements: "Elemente",
  proposalGroupUpdates: "Aktualisierungen",
  proposalGroupRelationships: "Beziehungen",
  proposalGroupTimeline: "Timeline",
  proposalGroupPresence: "Anwesenheit",
  applyGroup: "Gruppe übernehmen",
  candidateChoiceLabel: "Welches Element ist gemeint?",
  candidateUnchosen: "Noch nicht gewählt",
  candidateCreateNew: "Neu anlegen",
  candidateChoiceHint:
    "Der Name passt zu mehreren Elementen. Wähle, welches gemeint ist; bis dahin wird nichts angelegt.",
  candidateExistsLabel: "Gibt es schon in der Welt",
  candidateExistsHint:
    "Ein Eintrag mit diesem Namen ist schon da. Ergänzen füllt dort nur, was fehlt, und übernimmt, was du an diesem Vorschlag geändert hast.",
  candidateExtend: "„{name}“ ergänzen",
  candidateDependentHint:
    "Hängt an einem Vorschlag, bei dem noch zu wählen ist, welches Element gemeint ist.",
  claimStatusLabel: "Aussage einordnen",
  claimUnresolved: "Ungeklärt / mehrdeutig",
  claimObjectiveFact: "Objektiver Weltfakt",
  claimNarrator: "Aussage des Erzählers",
  claimCharacterKnows: "Figur weiß es",
  claimCharacterBelieves: "Figur glaubt es",
  claimCharacterClaims: "Figur behauptet es",
  claimNotCanonHint:
    "Diese Aussage bleibt als nicht-objektive Einordnung im Review und wird nicht als Weltfakt übernommen.",
  classifyObjectiveBeforeApply:
    "Nur als objektiver Weltfakt eingeordnete Aussagen können in das Weltmodell übernommen werden.",
  proposalBefore: "Bisher:",
  proposalSuggested: "Vorschlag:",
  proposalReplace: "Ersetzen",
  proposalTooLong: "Höchstens {limit} Zeichen.",
  proposalNoMoment: "ohne Zeitpunkt",
  proposalType: "Art",
  proposalNotes: "Notizen",
  proposalActive: "Besteht",
  proposalDeath: "Todeszeitpunkt",
  proposalPositions: "Positionen",
  proposalYes: "ja",
  proposalNo: "nein",
  proposalCut: "Gekürzt auf {limit} Zeichen.",
  proposalShorten: "{field}: höchstens {limit} Zeichen. Bitte über „Bearbeiten“ kürzen.",
  proposalShortenFirst: "Erst über „Bearbeiten“ kürzen.",
  proposalShortenAlias: "Ein Alias: höchstens {limit} Zeichen. Bitte über „Bearbeiten“ kürzen.",
  proposalOnSuggestion: "Bezieht sich auf den Vorschlag „{name}“, der noch nicht übernommen ist.",
  proposalLeftOpen:
    "Noch offen: {n} {n|Eintrag|Einträge}. Dort steht inzwischen etwas anderes. Prüfe {n|die Karte|die Karten}; was ersetzt werden soll, muss neu angehakt werden.",
  proposalGone: "gelöscht",
  proposalName: "Name",
  proposalLabel: "Bezeichnung",
  proposalDescription: "Beschreibung",
  proposalAliases: "Aliasse, durch Komma getrennt",
  proposalTitle: "Titel",
  proposalDate: "Datum",
  proposalNote: "Notiz",
  proposalFrom: "Von",
  proposalTo: "Nach",
  proposalElement: "Element",
  proposalPlace: "Ort",
  proposalMoment: "Zeitpunkt",
  proposalDirected: "Gerichtete Beziehung",
  agentTraceSteps: "Ablauf ({n} {n|Schritt|Schritte})",
  processingChapterGroups: "Kapitel werden gelesen …",
  assistantSearchingWorld: "Ich durchsuche deine Welt …",
  contextNChaptersForced: "Kontext: Kapitelauswahl ({n})",
  contextEntireWorld: "Kontext: gesamte Welt",
  resetSelection: "Auswahl zurücksetzen",
  messageToAssistantLabel: "Nachricht an den lokalen Assistenten",
  messagePlaceholder: "Figur anlegen, Beziehung ändern, Timeline prüfen …",
  cancelRequest: "Anfrage abbrechen",
  sendMessage: "Nachricht senden",
  manuscriptReadOnlyNote:
    "Das Manuskript ist nur lesbarer Kontext. Änderungen daran werden nie automatisch angewendet.",
  newChatConfirmDescription:
    "Der aktuelle Gesprächsverlauf wird gelöscht. Das kann nicht rückgängig gemacht werden.",
  startNewChat: "Neuer Chat starten",
  sources: "Quellen",
  planningContext: "Planung",
  sourceSetAside: "Zurückgestellt",
  sourceDeleted: "Gelöscht",
  planningContextNotice: "Storyboard-Planung · nicht Kanon",
  openPlanningSource: "Planungsquelle öffnen: {title}",
  createElementLabel: "Element anlegen · {name}",
  withoutName: "Ohne Namen",
  updateElementLabel: "Element ergänzen · {name}",
  createMomentLabel: "Zeitpunkt anlegen · {title}",
  createRelationshipLabel: "Beziehung anlegen · {from} ↔ {to}",
  updateRelationshipStateLabel: "Beziehungsstand ändern · {label}",
  statusFallback: "Status",
  rearrangeElementsLabel: "Elemente thematisch neu anordnen",
  setDeathMomentLabel: "Todeszeitpunkt setzen · {name}",
  newPrefix: "Neu",
  defaultElementName: "Neues Element",
  // Backend-generated deterministic replies (see src/quiltor/modules/assistant/*.py).
  // The backend sends messageKey/messageParams/messageItems instead of literal text so
  // locale files remain the source of wording for all replies, including deterministic ones.
  whichElementDoYouMean: "Welches Element meinst du?",
  duplicateElementExists:
    "„{name}“ existiert bereits. Deshalb habe ich kein doppeltes Element vorgeschlagen. Du kannst stattdessen den vorhandenen Steckbrief oder seine Beziehungen ergänzen.",
  broadScopeMessage:
    "Das betrifft alle {chapterCount} Kapitel. Eine einzelne Anfrage bekäme dafür entweder nicht genug Kontext oder nicht genug Antwortraum. Ich kann die Kapitel stattdessen Teil für Teil lesen, lokal geschätzt {minMinutes}\u2060\u2013\u2060{maxMinutes} Minuten. Wähle einzelne Kapitel aus, oder lass mich alle Kapitel in Teilen lesen.",
  broadScopeMessageOne:
    "Das betrifft dein ganzes Kapitel. Eine einzelne Anfrage bekäme dafür entweder nicht genug Kontext oder nicht genug Antwortraum. Ich kann das Kapitel stattdessen Teil für Teil lesen, lokal geschätzt {minMinutes}\u2060\u2013\u2060{maxMinutes} Minuten. Wähle es selbst aus, oder lass mich das Kapitel in Teilen lesen.",
  proseRefusal:
    "Ich schreibe oder vervollständige keine Romanprosa. Ich kann die geplante Szene aber anhand deiner Welt analysieren, Widersprüche finden, beteiligte Figuren und Beziehungen ordnen oder ihre Konsequenzen als Notizen vorbereiten.",
  unsourcedManuscriptNote:
    "Hinweis: Diese manuskriptbezogene Aussage ist ohne gültige Quellenangabe unbelegt.",
  taskIncompleteMissing:
    "Ich konnte die Aufgabe noch nicht vollständig als sicheren Vorschlag vorbereiten. Es fehlen: {items}. Es wurde nichts angewendet.",
  proposalsPreparedOne:
    "1 Änderung als prüfbarer Vorschlag vorbereitet. Es wurde noch nichts angewendet.",
  proposalsPreparedMany:
    "{n} zusammengehörige Änderungen als prüfbarer Vorschlag vorbereitet. Es wurde noch nichts angewendet.",
  auditFoundIssues:
    "Strukturell vollständig geprüft: {relationships} {relationships|Beziehung|Beziehungen} mit {relationshipStates} {relationshipStates|Zeitstand|Zeitständen}, {elements} {elements|Element|Elemente}, {timelineMoments} {timelineMoments|Zeitpunkt|Zeitpunkte} und {presenceEntries} {presenceEntries|Anwesenheits-Eintrag|Anwesenheits-Einträge}. Gefunden: {items}. Es wurde nichts geändert.",
  auditNoIssues:
    "Strukturell vollständig geprüft: {relationships} {relationships|Beziehung|Beziehungen} mit {relationshipStates} {relationshipStates|Zeitstand|Zeitständen}, {elements} {elements|Element|Elemente}, {timelineMoments} {timelineMoments|Zeitpunkt|Zeitpunkte} und {presenceEntries} {presenceEntries|Anwesenheits-Eintrag|Anwesenheits-Einträge}. Keine technischen Widersprüche gefunden. Ob Richtung und Beschriftung inhaltlich zur Geschichte passen, ist damit nicht geprüft; dafür müssen konkrete Manuskriptstellen als Belege ausgewertet werden.",
  issueMissingEndpoint: "Beziehung {id} hat einen fehlenden Endpunkt",
  issueDuplicateRelationship: "Beziehung {id} ist strukturell doppelt",
  issueMissingMoment: "Beziehung {id} verweist auf einen fehlenden Zeitpunkt {momentId}",
  issueDuplicateMomentState: "Beziehung {id} hat mehrere Stände am selben Zeitpunkt {momentId}",
  issuePresenceBackward:
    "{name} wechselt laut Anwesenheit den Ort, aber das Zieldatum liegt vor dem Ausgangsdatum",
  issuePresenceSameDay: "{name} wechselt laut Anwesenheit am selben Tag den Ort",
  issuePresenceAfterDeath:
    "{name} ist laut Anwesenheit am Zeitpunkt „{moment}“ noch an einem Ort, stirbt aber schon am Zeitpunkt „{death}“",
  issueMomentDateOrder:
    "Zeitpunkt „{moment}“ steht in der Timeline nach „{previous}“, trägt im Figurenboard aber ein früheres Datum",
  kindCreateElement: "neues Element",
  kindUpdateElement: "Element aktualisieren",
  kindCreateTimelineMoment: "neuer Zeitpunkt",
  kindCreateRelationship: "neue Beziehung",
  kindSetRelationshipAtMoment: "Beziehungsstand ändern",
  kindMarkDeceased: "Todeszeitpunkt setzen",
  kindArrangeElements: "Elemente anordnen",
  kindSetPresence: "Anwesenheit setzen",
  duplicateElementIssue: "doppeltes Element",
  duplicateMomentIssue: "doppelter Zeitpunkt",
  batchSummary:
    "{chapters} Kapitel verarbeitet, {proposals} {proposals|Vorschlag|Vorschläge} vorbereitet. Jeder Vorschlag kann einzeln geprüft und übernommen werden.",
  batchSummaryOne:
    "{chapters} Kapitel verarbeitet, 1 Vorschlag vorbereitet. Jeder Vorschlag kann einzeln geprüft und übernommen werden.",
  chapterGroupLabel: "Liest: {titles}",
  chapterGroupPartLabel: "Liest: {titles}. Teil {part} von etwa {parts}",
  chapterPartsDone: "{done} von etwa {total} {total|Teil|Teilen} fertig",
  // Partial result of a world update (T-416): a failed part is missing, the rest holds.
  batchSummaryPartial:
    "{proposals} Vorschläge vorbereitet, aber nicht alles wurde gelesen. Was fehlt, steht im Hinweis. Jeder Vorschlag kann einzeln geprüft und übernommen werden.",
  batchSummaryPartialOne:
    "1 Vorschlag vorbereitet, aber nicht alles wurde gelesen. Was fehlt, steht im Hinweis. Jeder Vorschlag kann einzeln geprüft und übernommen werden.",
  extractionPartialEmpty: "Im gelesenen Teil wurde nichts Neues gefunden.",
  extractionMissingTitle: "Nicht alles wurde gelesen.",
  extractionMissingLead: "Es fehlt:",
  extractionMissingChapter: "„{title}“, das ganze Kapitel ({reason})",
  extractionMissingFrom: "„{title}“, ab „{start} …“ bis zum Ende ({reason})",
  extractionMissingRange: "„{title}“, die Stelle ab „{start} …“ ({reason})",
  extractionMissingNote: "Notiz zu „{title}“ ({reason})",
  extractionMissingMore: "und {count} weitere",
  extractionMissingRest: "Die Vorschläge unten gelten für den Rest.",
  extractionMissingUnknown:
    "Was fehlt, ließ sich nicht feststellen. Starte „Welt aktualisieren“ für deine Auswahl noch einmal.",
  extractionMissingSplit:
    "Teile lange Kapitel in kürzere auf und starte „Welt aktualisieren“ dafür noch einmal.",
  extractionMissingOtherAi: "Ein neuer Start hilft hier nicht, eine andere KI vielleicht.",
  extractionMissingSomeNoRestart:
    "Bei zu langen Kapiteln hilft das nicht. Teile sie vorher in kürzere auf.",
  extractionMissingSomeTooMuch:
    "Wo der Text zu viel für die KI war, hilft das nicht, eine andere KI vielleicht.",
  extractionMissingAgainOne:
    "Um das Fehlende nachzuholen, starte „Welt aktualisieren“ für dieses Kapitel noch einmal.",
  extractionMissingAgainMany:
    "Um das Fehlende nachzuholen, starte „Welt aktualisieren“ für diese Kapitel noch einmal.",
  // Going on from the finished parts (T-346).
  extractionResume: "Weiter ab Teil {part}",
  extractionResumeHint:
    "„Weiter ab Teil {part}“ behält, was davor gelesen wurde. Haben sich Kapitel, Welt, KI oder Sprache geändert, beginnt die KI von vorn, ebenso nach einem Update oder nach 7 Tagen.",
  extractionResumeStale:
    "Während die KI las, wurde am Manuskript, an der Welt oder am Storyboard etwas geändert. Das neue Ergebnis passt nicht mehr dazu.",
  extractionStandsBelow:
    "Neuer Durchgang. Die früheren Vorschläge stehen unverändert darüber. Was du dort schon übernommen hast, ignorierst oder ergänzt du hier. Was daran hängt, gilt dann für den vorhandenen Eintrag.",
  extractionReasonTimeout: "die KI hat zu lange gebraucht",
  extractionReasonValidation: "die Antwort war nicht lesbar",
  extractionReasonEngine: "die KI war nicht erreichbar",
  extractionReasonNotPickedUp: "kein offener Tab hat sie übernommen",
  extractionReasonTooLong: "das Kapitel ist zu lang",
  extractionReasonContextTooLarge: "zu viel Text auf einmal für diese KI",
  extractionReasonStopped: "die Aktualisierung wurde vorher beendet",
  extractionReasonOther: "unerwarteter Fehler",
  extractionEmpty:
    "In der gewählten Kapitelauswahl wurde kein neuer prüfbarer Weltzustand gefunden.",
  errorAssistantPremiumRequired:
    "Der KI-Assistent auf diesem Server steht nur mit Premium-Berechtigung zur Verfügung.",
  errorAssistantTooManyJobs:
    "Du hast schon {limit} {limit|offenen Auftrag|offene Aufträge}. Warte, bis {limit|er|einer} fertig ist.",
  assistantConsentLabel: "Zustimmung zur Server-KI",
  assistantConsentTitle: "Bevor die Server-KI deine Texte bekommt",
  assistantConsentWhat:
    "Für jede Anfrage gehen deine Frage, der bisherige Gesprächsverlauf und die dazu ausgewählten Teile aus Manuskript, Welt und Storyboards an Claude von Anthropic (Vertragspartner in Europa: Anthropic Ireland, Limited). Lässt du die Welt aus dem Manuskript ergänzen, gehen die gewählten Kapitel ganz dorthin.",
  assistantConsentWhere:
    "Die Texte werden außerhalb der Europäischen Union verarbeitet, zum Beispiel in den USA.",
  assistantConsentWithout:
    "Du musst nicht zustimmen: Die KI im Browser kommt ohne Anthropic aus. Sie rechnet auf deinem Gerät und braucht dafür einen passenden Browser.",
  assistantConsentAgree: "Zustimmen",
  assistantConsentUseBrowser: "KI im Browser verwenden",
  assistantConsentAgreed: "Zugestimmt am {time}: Die Server-KI sendet Texte an Anthropic.",
  assistantConsentWithdraw: "Zustimmung widerrufen",
  errorAssistantConsentRequired:
    "Die Server-KI braucht zuerst deine Zustimmung. Du findest die Frage oben im Assistenten.",
  errorAssistantConsentOutdated:
    "Der Hinweis zur Server-KI hat sich geändert. Lade die Seite neu und lies ihn noch einmal.",
  errorAssistantRateLimited:
    "Das waren viele Anfragen in kurzer Zeit. Versuche es in {seconds} {seconds|Sekunde|Sekunden} noch einmal.",
} as const;
