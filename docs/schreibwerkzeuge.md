# Deutsche Schreibwerkzeuge

Für Manuskripte mit Schreibsprache `de-DE` stehen lokal zur Verfügung:

- Wörterbuch
- Synonyme
- Wortübersetzung
- Rechtschreibprüfung
- Grammatikprüfung
- Stilprüfung

Markierter Text kann nachgeschlagen werden. Einfügen, Ersetzen und Korrigieren geschieht erst nach einer ausdrücklichen Aktion und bleibt per Undo rückgängig machbar.

Das geführte Setup installiert die Sprachwerkzeuge standardmäßig:

```bash
quiltor install
```

Daten liegen unter:

```text
data/writing-assistance/
```

bei pipx/CLI-Installationen standardmäßig unter:

```text
~/.quiltor/data/writing-assistance/
```

Bestehende Daten aus dem früheren Verzeichnis `data/language/` werden beim ersten Start
automatisch und sicher übernommen; ein manueller Umzug ist nicht nötig.

LanguageTool benötigt **Java 17+**. Ohne LanguageTool bleibt die Rechtschreibprüfung des Browsers verfügbar.

Im Reiter **Grammatik** lassen sich unter „Regeln“ Rechtschreibung, Zeichensetzung, Grammatik sowie Wortwahl und Ausdruck einzeln abschalten. Das gilt ab der nächsten Prüfung und wird mit der Welt gespeichert.

Im Reiter **Stil** der Schreibhilfe prüft LanguageTool ein Kapitel auf lange Sätze, mehrere kurze Sätze hintereinander, Wortwiederholungen und Phrasen. Die Prüfung läuft nur auf Knopfdruck und getrennt von der Grammatikprüfung; ihre Markierungen stehen nur im Text, solange der Reiter offen ist. Auf einem kleinen Bildschirm bleiben sie auch stehen, wenn die Schreibhilfe geschlossen ist, bis ein anderer Reiter oder „Kapitel“ gewählt wird; danach, und solange die Stilprüfung nichts gefunden hat, stehen dort die Markierungen der Grammatikprüfung. Unter „Regeln“ lassen sich die Gruppen ab- und weitere einschalten: Füllwörter, Passiv, gleiche Satz- und Absatzanfänge, zu oft verwendete Wörter, blasse Verben, Modalverben, Sätze mit „man“, Konjunktionen am Satzanfang und sehr einfacher Text. Sie sind am Anfang aus, weil sie den Stil beurteilen und keine Fehler finden: Vieles davon ist in Prosa gewollt. Wo dort eine Zahl steht, lässt sich die Schwelle ändern; bei einem Anteil von 0 wird jede Stelle gemeldet. Trifft mehr als eine Regel dasselbe Wort, steht es nur unter einer davon. Beides wird mit der Welt gespeichert. Unter „Wortlisten“ stehen die Wörter, die Quiltor melden oder ignorieren soll, je Liste bis zu 500. Eigene Wörter findet Quiltor schon beim Schreiben und auch ohne LanguageTool. Anteile in Prozent gelten je Abschnitt: Einen langen Text prüft Quiltor in Abschnitten von höchstens 20 000 Zeichen. Ein Lauf dauert höchstens 50 Sekunden; was bis dahin nicht geprüft ist, steht über den Fundstellen: „12 von 40 Absätzen geprüft“.

Solange der Reiter **Stil** gewählt ist, steht neben jedem Absatz ab zehn Wörtern ein Strich, der sagt, wie leicht er sich liest: durchgezogen für leicht, gepunktet für etwas anspruchsvoller, doppelt für schwer. Die Erklärung der drei Striche steht im Reiter. Den Wert für das ganze Kapitel, von 0 bis 100, zeigt „Kapitel“ unter den Wörtern. Er entsteht nach der Formel von Flesch und Amstad aus Satzlänge und Silben je Wort und ist eine Orientierung, kein Urteil.

Externe LanguageTool-kompatible Dienste werden ausschließlich verwendet, wenn:

```bash
QUILTOR_LANGUAGETOOL_EXTERNAL_OPT_IN=1
```

gesetzt ist. Ohne Opt-in verlassen Kapiteltexte und Suchbegriffe für diese Funktion das Gerät nicht.

Für Server ohne Java, etwa das Docker-Image, gibt es einen LanguageTool-Server als eigenen Dienst:

```bash
QUILTOR_LANGUAGETOOL_URL=http://languagetool:8010
QUILTOR_LANGUAGETOOL_EXTERNAL_OPT_IN=1
```

Mit beiden Werten läuft die Grammatikprüfung über diesen Server. Die Schreibhilfe zeigt dann
weder den Installieren-Knopf noch den Java-Hinweis. Ist nur die URL gesetzt, meldet sie ohne lokale
Installation, dass der Dienst eingetragen, aber nicht freigegeben ist; mit installiertem JAR und Java
gilt sie als bereit, und der Hinweis „nicht freigegeben“ erscheint erst als Fehler beim Prüfen. Antwortet der Server nicht, erscheint
„Die Grammatikprüfung antwortet gerade nicht. Versuche es gleich erneut.“ (Fehlercode `writing_assistance.grammar_unavailable`).
Quiltor schreibt dabei keinen Kapiteltext ins Log oder in Fehlermeldungen.

## Sprachdaten für Wörterbuch, Synonyme und Übersetzung

Die Daten sind ein vorgebautes Datenpaket aus einem eigenen Daten-Release. Sie werden nachgeladen und nicht mit Quiltor ausgeliefert. Beim Installieren prüft Quiltor Größe und Prüfsumme, bevor es die Daten übernimmt. Sie stammen aus dem deutschen Wiktionary und aus OpenThesaurus und stehen als Ganzes unter CC BY-SA 4.0.

Bisher ist noch kein Paket veröffentlicht. Die Oberfläche zeigt dann „Die Sprachdaten folgen mit einem späteren Update.“, und `quiltor install` kann die Daten noch nicht laden. Die Rechtschreibprüfung des Browsers bleibt verfügbar.

Wer Quiltor als Server betreibt, installiert die Daten selbst: einmal `quiltor install` auf dem Server, sobald ein Paket veröffentlicht ist. Die Datei liegt im Datenverzeichnis, beim Docker-Image also im Volume `/data`, und überlebt ein Image-Update. Ein Server lädt von sich aus nichts nach.

Quellen, Versionen, Checksummen, Lizenzen und Attributionen stehen im Installationsmanifest und in [THIRD-PARTY-NOTICES.md](../THIRD-PARTY-NOTICES.md).
