# Own AI

The assistant can have an answer computed in three ways:

- **Server AI:** the model you set up on the server as its operator (the local runtime or an
  external OpenAI-compatible endpoint, see [The local assistant](../assistant.md)). On a
  multi-user server an account needs the premium role for it (`QUILTOR_PREMIUM_ROLE`).
- **AI in the browser (WebLLM):** a model that runs in the user's own browser, on their own
  graphics card (WebGPU). The server builds the prompt and checks the answer just as it does
  for the server AI; only the computing happens in the browser. It needs neither the premium
  role nor a model on the server.
- **Your own key:** a model of OpenAI, OpenRouter or Anthropic that the browser calls straight at the
  provider with the author's API key, see [Your own key](#your-own-key).

Where the server AI is an outside provider (Claude by Anthropic), every account agrees before
its first use: [Which data the server AI sends to Anthropic](data-handling-server-ai.md).

Which engines can be chosen depends on the setup and on what the account may use:

| Setup                                 | Engines                                                                     |
| ------------------------------------- | --------------------------------------------------------------------------- |
| on one's own computer, no sign-in     | only the model on this computer ("On this computer"), no switch             |
| hosted, account with the premium role | server AI and AI in the browser, with a switch                              |
| hosted, account without it            | AI in the browser; "Server AI" is greyed out in the switch, with the reason |

On a hosted server the AI in the browser stays available with the premium role too: whoever
does not want to send their text to the server computes in their own browser. Running Quiltor
on one's own computer already puts the model there; an AI in the browser would add nothing.

## Which devices can run the AI in the browser

The page checks the device before it offers the model for download or sends a request, and says
why when it is not enough. It needs:

- WebGPU with a graphics chip. A browser without WebGPU, or with software rendering only, will not do.
- A storage binding (`maxStorageBufferBindingSize`) of at least 1 GB and a buffer
  (`maxBufferSize`) of at least 256 MB. Below that the page reports too little memory.
- At least 10 storage buffers per shader stage (`maxStorageBuffersPerShaderStage`). Firefox on macOS
  offers only 9; another browser helps there.
- No iPhone: the system ends the page before the model is loaded, even if the values above are
  enough. On an iPad the values decide.

## Your own key

Authors with neither the premium role nor a strong computer can enter an API key of their own on a
hosted server. "Own key" then stands beside the other engines in the switch. Only providers that were
tried with a real key are on offer. While there is none, the entry is missing.

How to set it up:

1. Create an API key at the provider and add credit there. A subscription to ChatGPT or Claude does
   not cover it; Quiltor does not take its sign-in.
2. Open the assistant, choose "Own key" and then the AI provider.
3. Enter the key and choose "Use key".

After that Quiltor shows only its last four characters.

- **Where the texts go:** the browser sends your questions, the chat so far and matching passages from
  manuscript and world straight to the provider in the USA, and the chosen chapters when you update
  the world. OpenRouter passes them on to whoever runs the model, possibly in another country.
- **What it costs:** the provider bills you for every request. Set yourself a spending limit there.
- **Where the key is kept:** only in your browser. Without "Remember on this device" it lasts until you
  close the tab or sign out. With the tick it stays in the browser's storage, also after signing out.
  "Forget key" deletes it. Another account in the same browser does not get it. It is in no world, no
  backup and no export, and the Quiltor server never receives it.
- **Several tabs:** which AI answers holds for the whole browser: choose another one in one tab and the
  others switch with it. A key without the tick stays in every tab you entered it in until you close
  that tab, even when you sign out in another one.
- **Which model answers:** without an entry `gpt-6-luna` at OpenAI, `openai/gpt-6-luna` at OpenRouter
  and `claude-haiku-5-5` at Anthropic. The field "Model" takes another one. Models that think before
  they answer cost more and take longer.

## Switching it on and off

`QUILTOR_ASSISTANT_CLIENT_AI` decides whether jobs may run on the user's own AI.

| Value           | Effect                                                                                                                                                                                                                |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| empty or `1`    | on (default)                                                                                                                                                                                                          |
| `0`             | off: `GET /api/capabilities` reports `instance.clientAi: false`, `GET /api/assistant/status` reports no `clientEngines`, and a job on an own AI as well as the relay routes answer `403 assistant.client_ai_disabled` |
| any other value | The start stops.                                                                                                                                                                                                      |

Only while it is on does the `Content-Security-Policy` let the page load from the model hosts
and call the three providers of an own key.

`QUILTOR_ASSISTANT_CLIENT_JOBS` limits how many such jobs one process runs at once. Each
account has at most one at a time.

## Deadlines

The server hands every model call to the browser and waits for its answer. The deadlines for
that can be set. A value outside the bounds stops the start, with a message naming the
variable and its bounds.

| Variable                                        | Meaning                                       | Default                     | Bounds     |
| ----------------------------------------------- | --------------------------------------------- | --------------------------- | ---------- |
| `QUILTOR_ASSISTANT_RELAY_ANSWER_SECONDS_WEBLLM` | seconds for one answer of the in-browser AI   | 300                         | 30 to 3600 |
| `QUILTOR_ASSISTANT_RELAY_ANSWER_SECONDS_CLOUD`  | seconds for one answer of a cloud provider    | 120                         | 10 to 600  |
| `QUILTOR_ASSISTANT_RELAY_JOB_MINUTES`           | minutes for a whole job, across all its calls | 40 in the browser, 20 cloud | 1 to 120   |

While the in-browser AI is still writing, the page says so, and its call may then run past its
deadline, up to nine minutes in all. When these signs stop, the call ends 150 seconds later, but not
before its deadline.

The page keeps shorter limits of its own, so a request ends with a reason and not with an expired
deadline:

- It counts from the moment it picks the call up, and answers 30 seconds before the deadline you set
  (for deadlines under 150 seconds, a fifth before). Loading the model and waiting for the graphics
  card are part of that time.
- Once the model has written something, the call ends 120 seconds after the last new text at the
  earliest.
- If the browser loads the model from its own storage and reports nothing for 90 seconds, the page
  gives the load up. The next call loads afresh.

A slow machine needs more time per answer for a large model. Raise the WebLLM deadline then,
rather than letting the whole job run longer.

## Behind a reverse proxy

The browser fetches its calls from `/api/assistant/relay/next`. The request stays open for up
to 25 seconds until a call is ready, so the proxy's read timeout must be 30 seconds or more.
The nginx default (`proxy_read_timeout 60s`) and Caddy's default are enough. If you set a value
of your own, keep it at 30 seconds or more.

An answer from the browser (`/api/assistant/relay/answer`) may be at most 256 KiB. Quiltor's
own client checks that before sending. A foreign client that sends more is refused without the
rest being read. Depending on the system, that client then sees an aborted connection instead
of `413` (on Windows, error 10053 for instance). That is deliberate: the server reads no
unbounded data just to deliver a refusal politely.

After a reload the page goes on with an open job (`POST /api/assistant/relay/resume`) once the
job's world is open again. The server then hands the open call out anew, at most ten times per
job and never beyond the time of the part or the job. Only the session that started the job may
go on with it.

If the page crashes while the in-browser AI loads or computes, for instance because the device has
too little memory, the next page does not load the model again by itself. It ends the open job,
says why and offers another try.

## Content Security Policy and the model download

The in-browser AI downloads its model from Hugging Face the first time, and its model
libraries from GitHub. For that the policy allows exactly these hosts in `connect-src`:

- `https://huggingface.co`: the model index and metadata.
- `https://*.cdn.hf.co`: the model files. Hugging Face serves them through regional CDN hosts
  such as `us.aws.cdn.hf.co` or `eu-west-3.aws.cdn.hf.co` and itself calls these hosts subject
  to change. A fixed list would break on every change, and first for users in other regions.
  This is the policy's only wildcard.
- `https://cdn-lfs-us-1.hf.co` and `https://cdn-lfs-eu-1.hf.co`: older storage hosts for large
  files.
- `https://raw.githubusercontent.com`: the model libraries (`.wasm`).

Hugging Face's xethub hosts (`cas-bridge.xethub.hf.co`, for instance) are left out on purpose.
They were not seen during the download and no longer appear in Hugging Face's host table.

Because Hugging Face can change its hosts, there is a way out if the download fails on the
policy (visible as a CSP violation in the browser console):

```bash
QUILTOR_CSP_CONNECT_EXTRA="https://new-host.example.org"
```

The variable takes `https://` origins without path and without wildcard, separated by spaces,
and appends them to `connect-src`. As a last resort, `QUILTOR_CSP=report-only` only reports
violations instead of blocking them.

For an own key the policy also allows exactly `https://api.openai.com`, `https://openrouter.ai` and
`https://api.anthropic.com`.

## Audit

Every assistant answer is recorded with the kind of engine that computed it: `server`,
`webllm` or `cloud`. It is the first step of the answer's trace (`agentTrace`) and the field
`engine` of the world's interaction log. For an own key the field
`provider` names the provider: `openai`, `openrouter` or `anthropic`. A model name or a key is never
in the log. Entries
recorded before this version count as `server`.
