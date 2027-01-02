# Eigene KI

Der Assistent kann eine Antwort auf drei Wegen rechnen lassen:

- **Server-KI:** das Modell, das du als Betreiber auf dem Server einrichtest (lokale Runtime
  oder ein externer, OpenAI-kompatibler Endpunkt, siehe [Der lokale Assistent](../assistent.md)).
  Im Mehrnutzerbetrieb braucht ein Konto dafür die Premium-Rolle (`QUILTOR_PREMIUM_ROLE`).
- **KI im Browser (WebLLM):** ein Modell, das im Browser der Nutzerin oder des Nutzers läuft,
  auf deren eigener Grafikkarte (WebGPU). Der Server baut den Prompt und prüft die Antwort wie
  bei der Server-KI; nur das Rechnen findet im Browser statt. Dafür braucht es keine
  Premium-Rolle und kein Modell auf dem Server.
- **Eigener Schlüssel:** ein Modell von OpenAI, OpenRouter oder Anthropic, das der Browser mit dem
  API-Schlüssel der Autorin oder des Autors direkt beim Anbieter aufruft, siehe
  [Eigener Schlüssel](#eigener-schlüssel).

Ist die Server-KI ein Anbieter von außen (Claude von Anthropic), stimmt jedes Konto vor der
ersten Nutzung zu: [Welche Daten die Server-KI an Anthropic sendet](datenverarbeitung-server-ki.md).

Welche Engines zur Wahl stehen, hängt vom Betrieb und von der Berechtigung ab:

| Betrieb                                 | Engines                                                                        |
| --------------------------------------- | ------------------------------------------------------------------------------ |
| auf dem eigenen Rechner, ohne Anmeldung | nur das Modell auf diesem Rechner („Auf diesem Rechner“), ohne Umschalter      |
| gehostet, Konto mit Premium-Rolle       | Server-KI und KI im Browser, mit Umschalter                                    |
| gehostet, Konto ohne Premium-Rolle      | KI im Browser; „Server-KI“ steht ausgegraut im Umschalter, mit dem Grund dafür |

Auf einem gehosteten Server bleibt die KI im Browser auch mit Premium wählbar: Wer seinen Text
nicht an den Server schicken will, rechnet im eigenen Browser. Wer Quiltor auf dem eigenen
Rechner betreibt, hat das Modell schon dort; eine KI im Browser brächte nichts dazu.

## Welche Geräte die KI im Browser rechnen können

Die Seite prüft das Gerät, bevor sie das Modell zum Herunterladen anbietet oder eine Anfrage
stellt. Sie sagt den Grund, wenn es nicht reicht. Nötig sind:

- WebGPU mit einem Grafikchip. Ein Browser ohne WebGPU oder mit reiner Software-Grafik reicht nicht.
- Eine Speicherbindung (`maxStorageBufferBindingSize`) von mindestens 1 GB und ein Puffer
  (`maxBufferSize`) von mindestens 256 MB. Darunter meldet die Seite zu wenig Speicher.
- Mindestens 10 Speicherpuffer je Shader-Stufe (`maxStorageBuffersPerShaderStage`). Firefox auf
  macOS bietet nur 9; dort hilft ein anderer Browser.
- Kein iPhone: Das System beendet die Seite, bevor das Modell geladen ist, auch wenn die Werte oben
  reichen. Bei einem iPad entscheiden die Werte.

## Eigener Schlüssel

Wer weder die Premium-Rolle noch einen starken Rechner hat, kann auf einem gehosteten Server einen
eigenen API-Schlüssel eintragen. „Eigener Schlüssel“ steht dann neben den anderen Engines im
Umschalter. Zur Wahl stehen nur Anbieter, die mit einem echten Schlüssel erprobt sind. Gibt es noch
keinen, fehlt der Eintrag.

So richtest du ihn ein:

1. Lege beim Anbieter einen API-Schlüssel an und lade dort Guthaben auf. Ein Abo für ChatGPT oder
   Claude gilt dafür nicht; seine Anmeldung nimmt Quiltor nicht an.
2. Öffne den Assistenten, wähle „Eigener Schlüssel“ und dann den KI-Anbieter.
3. Trage den Schlüssel ein und wähle „Schlüssel verwenden“.

Danach zeigt Quiltor nur noch die letzten vier Zeichen.

- **Wohin die Texte gehen:** Der Browser schickt deine Fragen, den bisherigen Chat und passende
  Stellen aus Manuskript und Welt direkt an den Anbieter in den USA, beim Aktualisieren der Welt die
  gewählten Kapitel. OpenRouter gibt sie an den Betreiber des Modells weiter, der in einem anderen
  Land sitzen kann.
- **Was es kostet:** Der Anbieter rechnet jede Anfrage mit dir ab. Setze dir dort eine Grenze für die
  Ausgaben.
- **Wo der Schlüssel liegt:** nur in deinem Browser. Ohne „Auf diesem Gerät merken“ gilt er, bis du
  den Tab schließt oder dich abmeldest. Mit dem Haken bleibt er im Speicher des Browsers, auch nach
  dem Abmelden. „Schlüssel vergessen“ löscht ihn. Ein anderes Konto im selben Browser bekommt ihn
  nicht. Er steht in keiner Welt, keiner Sicherung und keinem Export, und der Quiltor-Server bekommt
  ihn nie.
- **Mehrere Tabs:** Welche KI antwortet, gilt für den ganzen Browser: Wählst du in einem Tab eine
  andere, stellen sich die übrigen mit um. Ein Schlüssel ohne Haken bleibt in jedem Tab, in dem du ihn
  eingegeben hast, bis du diesen Tab schließt, auch wenn du dich in einem anderen abmeldest.
- **Welches Modell antwortet:** Ohne Eintrag ist es `gpt-6-luna` bei OpenAI, `openai/gpt-6-luna` bei
  OpenRouter und `claude-haiku-5-5` bei Anthropic. Im Feld „Modell“ kannst du ein anderes nennen.
  Modelle, die vor der Antwort nachdenken, kosten mehr und brauchen länger.

## Ein- und ausschalten

`QUILTOR_ASSISTANT_CLIENT_AI` steuert, ob Aufträge auf einer eigenen KI laufen dürfen.

| Wert              | Wirkung                                                                                                                                                                                                                |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| leer oder `1`     | an (Standard)                                                                                                                                                                                                          |
| `0`               | aus: `GET /api/capabilities` meldet `instance.clientAi: false`, `GET /api/assistant/status` meldet keine `clientEngines`, ein Auftrag mit eigener KI und die Relay-Routen antworten `403 assistant.client_ai_disabled` |
| jeder andere Wert | Der Start bricht ab.                                                                                                                                                                                                   |

Nur solange es an ist, erlaubt die `Content-Security-Policy` der Seite, von den Modell-Hosts zu laden
und die drei Anbieter eines eigenen Schlüssels aufzurufen.

`QUILTOR_ASSISTANT_CLIENT_JOBS` begrenzt, wie viele solche Aufträge ein Prozess gleichzeitig
führt. Jedes Konto hat höchstens einen zur Zeit.

## Fristen

Der Server reicht jeden Modellaufruf an den Browser weiter und wartet auf dessen Antwort. Die
Fristen dafür lassen sich einstellen. Ein Wert außerhalb der Grenzen bricht den Start ab, mit
einer Meldung, die Namen und Grenzen nennt.

| Variable                                        | Bedeutung                                           | Standard                | Grenzen     |
| ----------------------------------------------- | --------------------------------------------------- | ----------------------- | ----------- |
| `QUILTOR_ASSISTANT_RELAY_ANSWER_SECONDS_WEBLLM` | Sekunden für eine Antwort der KI im Browser         | 300                     | 30 bis 3600 |
| `QUILTOR_ASSISTANT_RELAY_ANSWER_SECONDS_CLOUD`  | Sekunden für eine Antwort eines Cloud-Anbieters     | 120                     | 10 bis 600  |
| `QUILTOR_ASSISTANT_RELAY_JOB_MINUTES`           | Minuten für einen ganzen Auftrag, über alle Aufrufe | 40 im Browser, 20 Cloud | 1 bis 120   |

Solange die KI im Browser noch schreibt, meldet die Seite das. Ihr Aufruf darf dann über seine Frist
hinaus laufen, insgesamt bis zu neun Minuten. Bleiben die Meldungen aus, endet er 150 Sekunden später,
aber nicht vor seiner Frist.

Die Seite hält eigene, kürzere Grenzen ein, damit die Anfrage mit einem Grund endet statt mit einer
abgelaufenen Frist:

- Sie zählt ab dem Moment, in dem sie den Aufruf abholt, und antwortet 30 Sekunden vor der
  eingestellten Frist (bei Fristen unter 150 Sekunden ein Fünftel davor). Das Laden des Modells und
  das Warten auf die Grafikkarte gehören dazu.
- Hat das Modell schon geschrieben, endet der Aufruf frühestens 120 Sekunden nach dem letzten neuen
  Text.
- Lädt der Browser das Modell aus seinem Speicher und meldet 90 Sekunden lang nichts, bricht die Seite
  das Laden ab. Der nächste Aufruf lädt neu.

Ein langsamer Rechner braucht für ein großes Modell mehr Zeit pro Antwort. Erhöhe dann die
Frist für WebLLM, statt den ganzen Auftrag länger laufen zu lassen.

## Hinter einem Reverse-Proxy

Der Browser holt seine Aufrufe über `/api/assistant/relay/next`. Die Anfrage bleibt bis zu
25 Sekunden offen, bis ein Aufruf bereitsteht. Der Lese-Timeout des Proxys muss deshalb
mindestens 30 Sekunden betragen. Der Standard von nginx (`proxy_read_timeout 60s`) und der
von Caddy reichen. Wer einen eigenen Wert setzt, bleibt bei 30 Sekunden oder mehr.

Eine Antwort des Browsers (`/api/assistant/relay/answer`) darf höchstens 256 KiB groß sein. Der
eigene Client prüft das vor dem Senden. Schickt ein fremder Client mehr, lehnt der Server ab,
ohne den Rest zu lesen. Je nach System sieht dieser Client dann statt `413` einen
abgebrochenen Verbindungsaufbau (unter Windows etwa Fehler 10053). Das ist so gewollt: Der
Server liest keine unbegrenzten Daten, nur um eine Ablehnung höflich zuzustellen.

Wird die Seite neu geladen, setzt sie einen offenen Auftrag fort (`POST
/api/assistant/relay/resume`), sobald seine Welt wieder geöffnet ist. Der Server gibt den offenen
Aufruf dann neu aus, höchstens zehnmal je Auftrag und nie über die Zeit des Teils oder des
Auftrags hinaus. Nur die Sitzung, die den Auftrag gestartet hat, darf ihn fortsetzen.

Stürzt die Seite dagegen ab, während die KI im Browser lädt oder rechnet, etwa weil das Gerät zu
wenig Speicher hat, lädt die nächste Seite das Modell nicht von selbst wieder. Sie beendet den
offenen Auftrag, sagt den Grund und bietet einen neuen Versuch an.

## Content-Security-Policy und der Modell-Download

Die KI im Browser lädt ihr Modell beim ersten Mal direkt von Hugging Face und die
Modellbibliotheken von GitHub. Dafür erlaubt die Policy in `connect-src` genau diese Hosts:

- `https://huggingface.co`: Verzeichnis und Metadaten der Modelle.
- `https://*.cdn.hf.co`: die Modelldateien. Hugging Face liefert sie über regionale CDN-Hosts
  wie `us.aws.cdn.hf.co` oder `eu-west-3.aws.cdn.hf.co` aus und nennt diese Hosts selbst
  veränderlich. Eine feste Liste würde bei jedem Wechsel brechen, und zwar zuerst für
  Nutzerinnen und Nutzer in anderen Regionen. Das ist die einzige Wildcard der Policy.
- `https://cdn-lfs-us-1.hf.co` und `https://cdn-lfs-eu-1.hf.co`: ältere Speicher-Hosts für
  große Dateien.
- `https://raw.githubusercontent.com`: die Modellbibliotheken (`.wasm`).

Die xethub-Hosts von Hugging Face (etwa `cas-bridge.xethub.hf.co`) fehlen bewusst. Sie wurden
beim Download nicht beobachtet und stehen nicht mehr in der Host-Tabelle von Hugging Face.

Weil Hugging Face die Hosts wechseln kann, gibt es einen Ausweg, falls der Download an der
Policy scheitert (in der Browser-Konsole als CSP-Verletzung sichtbar):

```bash
QUILTOR_CSP_CONNECT_EXTRA="https://neuer-host.example.org"
```

Die Variable nimmt `https://`-Origins ohne Pfad und ohne Wildcard, getrennt durch Leerzeichen,
und hängt sie an `connect-src` an. Als letzter Ausweg meldet `QUILTOR_CSP=report-only`
Verletzungen nur, statt sie zu blockieren.

Für einen eigenen Schlüssel erlaubt die Policy außerdem genau `https://api.openai.com`,
`https://openrouter.ai` und `https://api.anthropic.com`.

## Protokoll

Jede Antwort des Assistenten wird mit der Art der Engine protokolliert, die sie gerechnet hat:
`server`, `webllm` oder `cloud`. Das steht als erster Schritt im Verlauf der Antwort
(`agentTrace`) und als Feld `engine` im Interaktionsprotokoll der Welt. Bei einem eigenen
Schlüssel nennt das Feld `provider` den Anbieter: `openai`, `openrouter` oder `anthropic`. Ein
Modellname oder ein Schlüssel steht nie im Protokoll. Ältere Einträge, die vor dieser Version entstanden sind, gelten
als `server`.
