// Provider probe for T-61 part 8. One request per button, the key never leaves the tab
// except in the Authorization / x-api-key header to the provider itself.

const SCHEMA = {
  type: "object",
  properties: { answer: { type: "string", maxLength: 40 } },
  required: ["answer"],
  additionalProperties: false,
};
const PROMPT = 'Antworte als JSON-Objekt {"answer": "..."} mit genau dem Wort "Hafen".';

const PROVIDERS = [
  {
    id: "openai",
    name: "OpenAI",
    url: "https://api.openai.com/v1/chat/completions",
    model: "gpt-4o-mini",
    dialect: "json_schema",
    extraHeaders: {},
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    url: "https://openrouter.ai/api/v1/chat/completions",
    model: "openai/gpt-4o-mini",
    dialect: "json_schema",
    extraHeaders: {},
  },
  {
    id: "anthropic",
    name: "Anthropic (OpenAI-kompatibel)",
    url: "https://api.anthropic.com/v1/chat/completions",
    model: "claude-haiku-4-5",
    dialect: "json_object",
    extraHeaders: { "anthropic-dangerous-direct-browser-access": "true" },
  },
];

const results = {};

export function redact(text, key) {
  if (!key) return text;
  let out = text.split(key).join("[KEY]");
  for (const variant of [encodeURIComponent(key), btoa(key)])
    out = out.split(variant).join("[KEY]");
  // Providers often echo a shortened key such as "sk-abc...wxyz".
  if (key.length > 12) {
    out = out.split(key.slice(0, 8)).join("[KEY-PREFIX]").split(key.slice(-4)).join("[KEY-SUFFIX]");
  }
  return out;
}

function body(provider, model, strictFalse) {
  const base = { model, messages: [{ role: "user", content: PROMPT }], max_tokens: 60 };
  if (provider.dialect === "json_object" || !strictFalse) {
    return { ...base, response_format: { type: "json_object" } };
  }
  return {
    ...base,
    response_format: {
      type: "json_schema",
      json_schema: { name: "probe", strict: false, schema: SCHEMA },
    },
  };
}

async function run(provider, ui) {
  const key = ui.key.value.trim();
  const out = { provider: provider.id, url: provider.url, model: ui.model.value.trim() };
  if (!key) {
    ui.show({ ...out, result: "kein Schlüssel" }, "");
    return;
  }
  const strictFalse = provider.dialect === "json_schema";
  out.response_format = strictFalse ? "json_schema strict:false" : "json_object";
  out.sentHeaders = ["content-type", "authorization", ...Object.keys(provider.extraHeaders)];
  const started = performance.now();
  let raw = "";
  try {
    const response = await fetch(provider.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${key}`,
        ...provider.extraHeaders,
      },
      body: JSON.stringify(body(provider, out.model, strictFalse)),
    });
    out.cors = "ok (Antwort lesbar)";
    out.status = response.status;
    out.exposedHeaders = [...response.headers.keys()];
    raw = await response.text();
    try {
      const parsed = JSON.parse(raw);
      const content = parsed?.choices?.[0]?.message?.content;
      if (typeof content === "string") {
        try {
          out.contentIsJson = typeof JSON.parse(content).answer === "string";
        } catch {
          out.contentIsJson = false;
        }
      }
      if (parsed?.error) out.error = parsed.error.type ?? parsed.error.code ?? "error";
    } catch {
      out.bodyIsJson = false;
    }
  } catch (error) {
    out.cors = "blockiert oder Netzfehler";
    out.fetchError = String(error);
  }
  out.ms = Math.round(performance.now() - started);
  ui.show(out, redact(raw, key));
}

function card(provider) {
  const fs = document.createElement("fieldset");
  fs.innerHTML = `<legend>${provider.name}</legend>
    <label>Endpunkt: <code>${provider.url}</code></label>
    <label>Modell <input type="text" value="${provider.model}" /></label>
    <label>Schlüssel <input type="password" autocomplete="off" /></label>
    <button type="button">Einen Aufruf senden</button>
    <table><tbody></tbody></table>
    <details><summary>Rohtext (Schlüssel geschwärzt)</summary><pre></pre></details>`;
  const [model, key] = fs.querySelectorAll("input");
  const tbody = fs.querySelector("tbody");
  const pre = fs.querySelector("pre");
  const ui = {
    model,
    key,
    show(out, rawText) {
      tbody.innerHTML = "";
      for (const [k, v] of Object.entries(out)) {
        const tr = tbody.insertRow();
        tr.insertCell().textContent = k;
        tr.insertCell().textContent = typeof v === "string" ? v : JSON.stringify(v);
      }
      pre.textContent = rawText || "(leer)";
      results[provider.id] = { ...out, raw: rawText.slice(0, 1500) };
      document.getElementById("summary").textContent = JSON.stringify(results, null, 2);
    },
  };
  fs.querySelector("button").addEventListener("click", () => run(provider, ui));
  return fs;
}

const host = document.getElementById("probes");
for (const provider of PROVIDERS) host.append(card(provider));
