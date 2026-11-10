# Provider probe (T-61 part 8, stage 1)

A spike, not product code. Nothing here is imported by `packages/client`, `src/quiltor` or
`dist/`. It answers, per cloud provider, whether a browser tab can call the chat endpoint
directly with the user's own key, before the cloud executor is written (plan §2 part 8, F9:
a provider that fails is left out of v1).

| Provider   | Endpoint                                        | Format sent                   | Extra header                                      |
| ---------- | ----------------------------------------------- | ----------------------------- | ------------------------------------------------- |
| OpenAI     | `https://api.openai.com/v1/chat/completions`    | `json_schema`, `strict:false` | –                                                 |
| OpenRouter | `https://openrouter.ai/api/v1/chat/completions` | `json_schema`, `strict:false` | –                                                 |
| Anthropic  | `https://api.anthropic.com/v1/chat/completions` | `json_object`                 | `anthropic-dangerous-direct-browser-access: true` |

Each button sends exactly one request with a one-property schema (`{"answer": string}`) and
`max_tokens: 60`. The page shows whether the response was readable (CORS), the status, the
headers sent and exposed, whether the content parsed as the schema, and the raw body with the
key redacted (`[KEY]`, plus prefix/suffix and URL/base64 variants). The key is held only in the
password field; nothing is stored. Without a key the button answers "kein Schlüssel" and sends
nothing.

Serve over http, not `file://`: `npx serve tools/evaluation/provider-probe`.

## Anleitung für dich (der Schlüssel gehört nur dir)

1. Öffne PowerShell im Ordner `quiltor` und starte:

   ```bash
   npx.cmd serve tools/evaluation/provider-probe
   ```

   Fragt npx „Ok to proceed?“, antworte mit `y`.

2. Öffne die angezeigte Adresse (meist `http://localhost:3000`) in Chrome oder Edge.
3. Für jeden Anbieter, bei dem du einen Schlüssel hast:
   - Setze beim Anbieter vorher ein kleines Ausgabenlimit. Ein Aufruf kostet Bruchteile eines Cents.
   - Füge den Schlüssel in das Feld „Schlüssel“ ein. Das Modell kannst du lassen.
   - Drücke **einmal** „Einen Aufruf senden“.
4. Kopiere den Block unter „Ergebnis zum Zurückschicken“ und schicke ihn zurück. Er enthält
   keinen Schlüssel. Schau trotzdem kurz drüber, bevor du ihn abschickst.
5. Hast du für einen Anbieter keinen Schlüssel, schreib das dazu. Dann bleibt er offen.
6. Schließe den Tab und beende serve mit Strg+C. Lösche Testschlüssel beim Anbieter, wenn du
   sie nur dafür angelegt hast.
