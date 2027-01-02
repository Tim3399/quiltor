# Welche Daten die Server-KI an Anthropic sendet

Das gilt für einen gehosteten Server mit Anmeldung, dessen Server-KI Claude von Anthropic ist
(`QUILTOR_AI_PROVIDER=anthropic`). Läuft die Server-KI auf einem eigenen Modell des Betreibers,
oder nutzt du Quiltor auf deinem Rechner, verlangt Quiltor keine Zustimmung.

Auch ein gehosteter Server, dessen KI ein anderer externer Anbieter ist, erreicht über
`QUILTOR_AI_URL`, fragt nicht nach Zustimmung. Sein Betreiber muss die Konten deshalb selbst
informieren.

## Was dorthin geht

Für jede Anfrage an die Server-KI: die Frage, der bisherige Gesprächsverlauf und die dazu
ausgewählten Teile aus Manuskript, Welt und Storyboards. Beim Ergänzen der Welt aus dem
Manuskript gehen die gewählten Kapitel ganz dorthin. Die KI im Browser sendet nichts an
Anthropic; sie rechnet auf dem Gerät der Autorin.

## Zustimmung

Vor der ersten Nutzung zeigt der Assistent einen Hinweis. Ohne Zustimmung nimmt der Server
keinen Auftrag für die Server-KI an. Gespeichert werden je Konto der Zeitpunkt und die Version
des Hinweises (`assistant-consent.sqlite3` im Datenordner, ohne Texte). Ändert sich der Hinweis,
fragt Quiltor neu. Widerrufen lässt sich die Zustimmung an derselben Stelle; ein wartender oder
laufender Auftrag sendet danach nichts mehr. Was schon gesendet wurde, holt ein Widerruf nicht
zurück.

## Was Anthropic dazu sagt

Gelesen am 2027-01-01. Maßgeblich sind die Seiten selbst, nicht diese Zusammenfassung.

| Thema                | Stand auf der Seite                                                                                                                                                                                                                                 | Seite                                                                                                                                                            |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Vertragspartner      | Für Kunden im Europäischen Wirtschaftsraum ist es Anthropic Ireland, Limited.                                                                                                                                                                       | [Commercial Terms](https://www.anthropic.com/legal/commercial-terms), gültig ab 2025-06-17                                                                       |
| Training             | Anthropic trainiert keine Modelle mit Inhalten von Geschäftskunden aus den Diensten.                                                                                                                                                                | [Commercial Terms](https://www.anthropic.com/legal/commercial-terms)                                                                                             |
| Auftragsverarbeitung | Der Kunde (hier: der Betreiber dieses Servers) ist Verantwortlicher, Anthropic Auftragsverarbeiter; für Übermittlungen gelten die EU-Standardvertragsklauseln.                                                                                      | [Data Processing Addendum](https://www.anthropic.com/legal/data-processing-addendum), gültig ab 2025-02-24                                                       |
| Aufbewahrung         | Ein- und Ausgaben der API werden in der Regel innerhalb von 30 Tagen gelöscht. Ausnahmen: Durchsetzung der Nutzungsregeln, gesetzliche Pflichten, andere Vereinbarungen. Markierte Inhalte bleiben bis zu 2 Jahre, Einstufungswerte bis zu 7 Jahre. | [How long do you store my organization's data?](https://privacy.claude.com/en/articles/7996866-how-long-do-you-store-my-organization-s-data), datiert 2026-07-01 |
| Zwischenspeicher     | Für strukturierte Antworten wird nur das Antwortschema bis zu 24 Stunden gehalten; beim Prompt-Caching liegen Zwischenwerte nur im Arbeitsspeicher, solange der Cache gilt.                                                                         | [API and data retention](https://platform.claude.com/docs/en/manage-claude/api-and-data-retention)                                                               |
| Ort                  | Das Rechnen kann in jeder Region stattfinden (`global`) oder nur in den USA (`us`); gespeichert wird in den USA. Eine EU-Region gibt es nicht.                                                                                                      | [Data residency](https://platform.claude.com/docs/en/manage-claude/data-residency)                                                                               |
| Unterauftragnehmer   | Anthropic führt eine eigene Liste.                                                                                                                                                                                                                  | [Subprocessors](https://www.anthropic.com/subprocessors)                                                                                                         |

Die längeren Fristen der „Covered Models“ gelten nicht für die Modelle, die Quiltor vorsieht
(Claude Sonnet 5.6, Claude Haiku 5.5); wer ein anderes Modell einstellt, prüft das auf der Seite
zur Aufbewahrung.

## Schutz des Kontos auf einem gehosteten Server

- Das Sitzungs-Cookie heißt `__Host-quiltor_session` und trägt `Secure`.
- Schreibende Anfragen müssen den `Origin` der öffentlichen Adresse tragen.
- Aufträge an den Assistenten sind je Sitzung auf 20 und je Adresse auf 60 in der Minute
  begrenzt. Die Grenze je Adresse wirkt nur, wenn `QUILTOR_TRUSTED_PROXIES` den Proxy davor nennt.
