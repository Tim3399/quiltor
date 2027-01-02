# Sync, Backup und lokale Daten

Wo deine Projekte liegen, wie Zugriff und Anmeldung funktionieren und wie ein Backup-Server mit Keycloak angebunden wird.

## Local-first heißt: dein Projekt gehört dir

Im lokalen Betrieb braucht Quiltor keinen Cloud-Account.

**Lokal und kostenlos im Rahmen der [Lizenz](../../README.md#status-und-lizenz). Kein Abo zum Schreiben.**

Jede Welt ist eine eigene SQLite-Datenbank auf deinem Rechner. Manuskript und Profile werden zusätzlich als lesbare Markdown-Spiegel ausgegeben. Automatische lokale Sicherungen und ein Versionsverlauf gehören zum Projektmodell.

Ein Remote-Backup ist optional und kann über einen eigenen Backup-Endpunkt betrieben werden.

Der kostenlose manuelle Projekttransfer als `.quiltor` überträgt den aktuellen
Projektinhalt einschließlich zurückgestellter Kapitel, Kapitelpapierkorb und benötigter
Bilder. Der Import erstellt eine neue Welt. Frühere Sicherungen und der Versionsverlauf
sind ausdrücklich nicht enthalten; für deren Wiederherstellung gibt es die Sicherungs-
und Verlaufsfunktionen. Der gewöhnliche Buchexport enthält nur Kapitel im Buch.

Eine erfolgreiche lokale Speicherung, eine wiederherstellbare Sicherung und eine Übertragung
an einen Backup-Server sind getrennte Vorgänge. Unter **Mehr → Versionen & Sicherungen**
gleicht im Reiter **Mit anderen Geräten abgleichen** die Schaltfläche **Jetzt synchronisieren**
ein Projekt mit einem kompatiblen Cloud-Endpunkt ab.
Bei konkurrierenden Änderungen oder Löschung gegen Offline-Bearbeitung bleiben die Fassungen
erhalten und erfordern eine ausdrückliche Auswahl. Es gibt keine automatische Übertragung
im Hintergrund und keine automatische Textzusammenführung. Ein ausgefallener Cloud-Endpunkt
sperrt den lokalen Editor nicht. Einrichtungen und Betriebsgrenzen beschreibt die
[Anleitung zum Cloud-Dienst](../../services/backup-server/README.md).

Ein kostenpflichtiges gehostetes Cloud-Angebot mit festem Preis, Kontingent und
Aufbewahrungsfrist ist noch nicht festgelegt. Daher gibt es hier auch keine Zusage zu
Kündigungsfristen, Ende-zu-Ende-Verschlüsselung oder Hostingregionen. Die Bedingungen eines
selbst betriebenen Endpunkts bestimmt dessen Betreiber. Bei einem gehosteten Webbetrieb
liegen die Projektdaten auf dem jeweiligen Server; das ist ein anderer Speicherort als
die lokale Werkstatt auf deinem Rechner.

Auch der lokale Assistent bleibt lokal:

- Modell-Runtime auf Loopback
- keine allgemeine Cloud-AI-Abhängigkeit
- externe LanguageTool-Dienste nur nach ausdrücklichem Opt-in
- keine Manuskript-Schreibtools im Assistant oder MCP

## Lokaler Zugriff und Authentifizierung

Es gibt keinen Modus „Authentifizierung aus“. Jede Anfrage besitzt eine Identität; lokal ist diese Identität einfach die Person an diesem Rechner.

Ohne `QUILTOR_OIDC_ISSUER` gilt die **lokale Identität**:

- ein Nutzer
- keine Login-Seite
- keine Kontenverwaltung

Zugriff wird in dieser Reihenfolge erkannt:

1. `Authorization: Bearer <token>` – für Skripte und MCP
2. `?token=<token>` – einmaliger Browser-Einstieg; die Weiterleitung entfernt den Parameter wieder
3. Loopback-Verbindung – nur noch für `python3 apps/web/server.py` aus dem Quell-Checkout

Seit 3.26 verlangen die Desktop-App und `quiltor run` einen Nachweis (S269-4). Das
Desktop-Fenster und der Browser, den `quiltor run` öffnet, bekommen beim Start einen Code in der
Adresse, der nur einmal gilt, tauschen ihn gegen ein Sitzungs-Cookie, und die Weiterleitung
entfernt ihn wieder. Das Token selbst steht dort nicht. Der Grund: Auf einem Rechner mit mehreren Benutzerkonten erreicht jedes Konto den Loopback-Port. Wer
den Port nur erreicht, sieht keine Welten mehr; das gilt nur noch für den Entwicklungsserver aus
dem Quell-Checkout. Mit `quiltor run --no-open` öffnest du die Adresse selbst, mit `?token=` und
dem Token aus `--print-token`. Solange das Fenster benutzt wird, verlängert Quiltor die Sitzung
von selbst.

Das automatisch generierte Token:

- entsteht bei jedem Prozessstart neu
- lebt nur im Arbeitsspeicher
- wird nicht auf die Festplatte geschrieben
- wird nur mit `--print-token` ausgegeben

| Variable               | Zweck                                                                                                                |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `QUILTOR_MASTER_TOKEN` | Gibt das Token fest vor. Für Tests bzw. Instanzen ohne Loopback-Bindung. Nicht in `~/.quiltor/config.env` speichern. |
| `QUILTOR_HOST`         | Bind-Adresse; Standard `127.0.0.1`.                                                                                  |

Eine Instanz auf `0.0.0.0` ohne OIDC kann sich nicht auf die lokale Loopback-Identität verlassen und verlangt daher ein Token. Für dauerhafte Web-Bereitstellung ist OIDC/Keycloak der vorgesehene Weg.

### Problembehebung

| Symptom                                            | Lösung                                                                                                                       |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `python3: command not found`                       | Unter Windows den installierten Python-Launcher mit `py -3.12` verwenden, in einer aktivierten virtuellen Umgebung `python`. |
| Assistent meldet „Lokales Modell nicht erreichbar“ | `PYTHONPATH=src python3 -m quiltor.infrastructure.inference.installer` ausführen und Server neu starten.                     |
| Download bricht ab                                 | Installer erneut starten; vorhandene vollständige Dateien werden wiederverwendet.                                            |
| Firewall/Virenscanner meldet `llama-server.exe`    | Die Binärdatei stammt aus dem offiziellen llama.cpp-Release und lauscht lokal.                                               |
| Port 8000 belegt                                   | `python3 apps/web/server.py 8080`                                                                                            |
| Andere Runtime / anderes Modell                    | `QUILTOR_AI_BINARY`, `QUILTOR_AI_MODEL` oder `QUILTOR_AI_URL` verwenden.                                                     |

## Backup und Keycloak

Keycloak kommt in zwei voneinander getrennten Rollen vor:

|           | Login an Quiltor                     | Backup-Endpunkt                                |
| --------- | ------------------------------------ | ---------------------------------------------- |
| Zweck     | Mehrbenutzer-Webinstanz              | Zugriff auf Remote-Backup                      |
| Pflicht   | Nein                                 | Für den bereitgestellten Backup-Endpunkt ja    |
| Client    | vertraulich                          | Backup-Server vertraulich + Quiltor öffentlich |
| Redirect  | `<QUILTOR_PUBLIC_URL>/auth/callback` | `http://127.0.0.1/*`                           |
| Variablen | `QUILTOR_OIDC_*`                     | `QUILTOR_BACKUP_OIDC_*`                        |

Die beiden Wege dürfen dieselbe Realm verwenden, sind aber technisch getrennt.

### Backup-Server: vertraulicher Client

Beispielname:

```text
quiltor-backup-server
```

Einstellungen:

- Client authentication: on
- Standard Flow: off
- Direct Access Grants: off

Der Backup-Server validiert eingehende Access-Tokens über Keycloak Token Introspection.

### Quiltor: öffentlicher Backup-Client

Beispiel:

```text
quiltor-desktop
```

Einstellungen:

- Client authentication: off
- Standard Flow: on
- Direct Access Grants: off
- PKCE: `S256`
- Redirect URI: `http://127.0.0.1/*`

Der wechselnde Loopback-Port ist beabsichtigt. Native Anwendungen sollen nach RFC 8252 dynamische Loopback-Ports verwenden können; deshalb darf der Keycloak-Client nicht auf einen einzigen festen Port eingeschränkt werden.

**Rückruf ohne Sitzung (ab 3.26, D-203).** Der Backup-Login läuft im System-Browser und kehrt über
`http://127.0.0.1:<port>/backup/callback` zurück. Früher galt: Keine der Anmelde-Routen ist
anonym, und der Desktop verlor nichts dabei, weil jede Loopback-Anfrage als Besitzer galt. Das
stimmt seit S269-4 nicht mehr, und der System-Browser hat kein Cookie des Desktop-Fensters.
Deshalb ist der Rückruf jetzt ohne Sitzung erreichbar. Gebunden ist er an den `state` der
Anmeldung, die dieses Quiltor selbst begonnen hat: in konstanter Zeit verglichen, nur einmal
gültig und höchstens zehn Minuten lang. PKCE bindet den Code weiter an den Prüfwert, den nur
dieser Prozess kennt. Der Rückruf legt keine Sitzung an. Jeder Fehler – ohne `state`, falscher,
verbrauchter oder abgelaufener `state`, Ablehnung beim Anbieter – zeigt dieselbe Seite ohne
Grund; der Grund steht im Server-Log.

### Scope `quiltor.backup`

Der bereitgestellte Backup-Endpunkt verlangt standardmäßig den Scope:

```text
quiltor.backup
```

Dadurch reicht nicht irgendein gültiges Token derselben Realm. Nur ein Token, das für diesen Zugriff vorgesehen ist, wird akzeptiert.

Optional kann zusätzlich eine Realm-Rolle verwendet werden, um den Scope nur ausgewählten Konten verfügbar zu machen.

### Backup-Server-Variablen

| Variable                                        | Zweck                                                                                         |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `QUILTOR_BACKUP_OIDC_ISSUER`                    | Realm-Issuer                                                                                  |
| `QUILTOR_BACKUP_OIDC_CLIENT_ID`                 | Client-ID des Backup-Servers                                                                  |
| `QUILTOR_BACKUP_OIDC_CLIENT_SECRET`             | Client-Secret für Introspection                                                               |
| `QUILTOR_BACKUP_OIDC_TRUSTED_ORIGINS`           | Weitere Origins, durch Kommas getrennt, auf die das Discovery-Dokument des Realms zeigen darf |
| `QUILTOR_BACKUP_PUBLIC_URL`                     | Öffentliche URL des Backup-Endpunkts                                                          |
| `QUILTOR_BACKUP_OIDC_SCOPE`                     | Benötigter Scope; Standard `quiltor.backup`                                                   |
| `QUILTOR_BACKUP_OIDC_ALLOWED_CLIENTS`           | Clients, deren Token schreiben dürfen, durch Kommas getrennt; Standard `quiltor-desktop`      |
| `QUILTOR_BACKUP_DEFAULT_LIMIT_BYTES`            | Speicher je Konto, wenn das Realm keinen vorgibt, in Byte oder `unlimited`; Standard 1 GiB    |
| `QUILTOR_BACKUP_HEADER_DEADLINE_SECONDS`        | Frist für den Anfragekopf; Standard `20`                                                      |
| `QUILTOR_BACKUP_BODY_BASE_DEADLINE_SECONDS`     | Grundfrist für den Anfragekörper; Standard `30`                                               |
| `QUILTOR_BACKUP_BODY_MIN_RATE_BYTES_PER_SECOND` | Mindestrate, mit der die Frist mit der Länge wächst; Standard `65536` (64 KiB/s)              |
| `QUILTOR_BACKUP_MAX_CONCURRENT_UPLOADS`         | Gleichzeitige Uploads je Konto; Standard `4`                                                  |

**Das Paar `QUILTOR_BACKUP_CLIENT_ID` und `QUILTOR_BACKUP_OIDC_ALLOWED_CLIENTS`.** Ab 3.26
nimmt der Backup-Server nur Token der Clients aus `QUILTOR_BACKUP_OIDC_ALLOWED_CLIENTS` an.
Wer Quiltor mit `QUILTOR_BACKUP_CLIENT_ID` auf einen eigenen Client stellt, muss denselben
Namen dort eintragen, sonst endet jede Sicherung mit `401`. `docker-compose.yml` leitet die
Liste ohne eigene Angabe aus `QUILTOR_BACKUP_CLIENT_ID` ab. Eine leere Liste lässt niemanden
herein.

Fehlen notwendige Authentifizierungswerte, startet der Backup-Endpunkt bewusst nicht.

Beispiel:

```bash
# Backup-Server
QUILTOR_BACKUP_OIDC_ISSUER=https://kc.example.com/realms/quiltor
QUILTOR_BACKUP_OIDC_CLIENT_ID=quiltor-backup-server
QUILTOR_BACKUP_OIDC_CLIENT_SECRET=...
QUILTOR_BACKUP_PUBLIC_URL=https://backup.quiltor.app
QUILTOR_BACKUP_OIDC_SCOPE=quiltor.backup

# Quiltor
QUILTOR_BACKUP_URL=https://backup.quiltor.app
QUILTOR_BACKUP_CLIENT_ID=quiltor-desktop
```

Der Client muss den Keycloak-Issuer des Backup-Dienstes nicht doppelt konfigurieren. Der Endpoint veröffentlicht seine Autorisierungsinformationen über:

```text
GET /.well-known/oauth-protected-resource
```

Quiltor liest diese Metadaten vor dem Login.

### Backup-Fehlerdiagnose

| Symptom                                              | Wahrscheinliche Ursache                                                    |
| ---------------------------------------------------- | -------------------------------------------------------------------------- |
| Keycloak-Fehlerseite, Quiltor erhält keinen Callback | Loopback-Redirect fehlt oder ist auf einen festen Port beschränkt          |
| Endpoint antwortet 401                               | Token fehlt oder ist abgelaufen                                            |
| Endpoint antwortet 403                               | Token ist gültig, trägt aber nicht den erforderlichen Scope                |
| Introspection schlägt fehl                           | Token und `QUILTOR_BACKUP_OIDC_ISSUER` gehören zu unterschiedlichen Realms |

## Lokale Daten, Verlauf und Wiederherstellung

- Jede Welt besitzt eine eigene SQLite-Datei unter `data/worlds/`.
- SQLite ist die maßgebliche Datenquelle.
- Manuskript- und Profil-Spiegel liegen je Welt unter `data/manuscripts/<welt-id>/` und `data/profiles/<welt-id>/`.
- Die Spiegel sind eine Ausgabe. Quiltor liest sie nicht ein. Änderst du eine Datei, legt Quiltor deine Fassung beim nächsten Speichern als „Von Hand …“ daneben. Welche Dateien Quiltor selbst geschrieben hat, merkt es sich in `data/mirror-state/<welt-id>.json`; eigene Dateien in den Ordnern fasst es nicht an, mit einer Ausnahme: Sieht der Name aus wie einer von Quiltor (`01 - ….md` oder „Von Hand …“) und kann eine Version die Datei so nicht mitnehmen, bekommt sie einen passenden „Von Hand …“-Namen; gelöscht wird sie nie. Jede andere Datei mit einem solchen Namen bleibt, wie sie ist; eine Version führt sie unter der zusammengesetzten Schreibweise ihres Namens oder lässt sie weg und vermerkt das im Protokoll. Ebenso lässt eine Version weg, was größer als 8 MiB ist, sich nicht lesen lässt oder keine Datei ist (etwa ein Ordner namens `x.md`). Reste eines abgebrochenen Schreibvorgangs heißen `.quiltor-mirror-*.tmp` und werden beim nächsten Speichern entfernt.
- Automatische SQLite-Sicherungen sind lokal wiederherstellbar.
- Revisionsprüfungen schützen vor Überschreiben durch veraltete Browser-Tabs.
- Jede Welt führt einen lokalen Versionsverlauf.
- Snapshots sind inhaltsadressiert; unveränderte Kapitel müssen nicht erneut gespeichert werden.
- **Automatische Versionen.** Das erste Speichern eines Tages oder nach einer halben Stunde Pause hält den Stand davor fest, datiert auf sein letztes Speichern. Eine Woche lang bleiben alle, dann einen Monat lang die neueste jedes Tages, ein Jahr lang die jeder Woche und danach die jedes Monats, höchstens 200 je Welt. Von dir festgehaltene Versionen und solche, die ein Abgleich oder eine Wiederherstellung angelegt hat, bleiben immer.
- Sie haben ein eigenes Kontingent: auf dem eigenen Rechner 1 GiB je Welt; auf einer gehosteten Instanz ein Viertel der Byte-Grenze des Kontos für alle seine Welten, auch die im Papierkorb (siehe [Installation](installation.md)). Gezählt werden die komprimierten Bytes, die nur automatische Versionen halten. Eine Version einer Welt mit Kartenbildern hält diese Bilder mit, deshalb wird eine solche Welt früher ausgedünnt; ein ersetztes Bild verschwindet mit den Versionen, die es halten.
- Ist das Kontingent voll und nichts Älteres mehr entbehrlich, entsteht keine weitere automatische Version, bis wieder Platz ist. Ebenso keine, solange der Datenträger fast voll ist, für eine Welt über 48 MiB (Datenbank und Spiegel), auf einem Speicher ohne Dateisperren oder solange Daten des Verlaufs nicht lesbar sind. Der Versionen-Dialog sagt, was davon zutrifft.
- Steht `history.sync_state_unreadable` im Protokoll, wird nirgends ausgedünnt und keine automatische Version angelegt. Repariere oder entferne die genannte Datei in `data/synchronization/`.
- Remote-Backup ist optional.
- Scheitert das Wiederherstellen einer fehlenden Welt immer wieder und nennt das Protokoll eine Datei `.<welt-id>.claim`, stammt sie von einem abgebrochenen Versuch (nur auf Dateisystemen ohne harte Links): Quiltor beenden, die Datei in `data/worlds/` löschen und erneut wiederherstellen.
- Weltinhalte, Modelle, Backups und Verlauf werden nicht öffentlich versioniert.

### Hinweise beim Upgrade älterer Versionen

Aktuelle Builds verwenden immer eine Identität. Lokal übernimmt die lokale Identität; nicht auf Loopback gebundene Instanzen ohne OIDC benötigen ein Token.

Markdown-Spiegel sind inzwischen pro Welt organisiert. Ältere flache Spiegeldateien werden nicht als maßgebliche Datenquelle betrachtet; SQLite bleibt autoritativ.

Der Server besitzt keinen globalen Zustand „diese Welt ist gerade geöffnet“. Eine Wiederherstellung muss daher nicht erst einen prozessweiten Open-World-State schließen.
