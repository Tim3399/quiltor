# Which data the server AI sends to Anthropic

This applies to a hosted server with sign-in whose server AI is Claude by Anthropic
(`QUILTOR_AI_PROVIDER=anthropic`). Where the server AI is a model of the operator's own, or you
run Quiltor on your own computer, Quiltor asks for no agreement.

A hosted server whose AI is another outside provider, reached through `QUILTOR_AI_URL`, asks for
no agreement either, so its operator has to inform the accounts.

## What goes there

For every request to the server AI: the question, the conversation so far and the parts of the
manuscript, world and storyboards selected for it. When the world is updated from the
manuscript, the chosen chapters go there in full. The AI in the browser sends nothing to
Anthropic; it computes on the author's device.

## Agreement

Before the first use the assistant shows a notice. Without agreement the server accepts no job
for the server AI. Per account the time and the version of the notice are stored
(`assistant-consent.sqlite3` in the data folder, no texts). When the notice changes, Quiltor
asks again. The agreement can be withdrawn in the same place; a waiting or running job sends
nothing after that. A withdrawal does not take back what was already sent.

## What Anthropic says about it

Read on 2027-01-01. The pages themselves are authoritative, not this summary.

| Subject              | What the page says                                                                                                                                                                                                    | Page                                                                                                                                                           |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Contracting company  | For customers in the European Economic Area it is Anthropic Ireland, Limited.                                                                                                                                         | [Commercial Terms](https://www.anthropic.com/legal/commercial-terms), effective 2025-06-17                                                                     |
| Training             | Anthropic does not train models on commercial customers' content from the services.                                                                                                                                   | [Commercial Terms](https://www.anthropic.com/legal/commercial-terms)                                                                                           |
| Processing on behalf | The customer (here: the operator of this server) is the controller, Anthropic the processor; the EU Standard Contractual Clauses apply to transfers.                                                                  | [Data Processing Addendum](https://www.anthropic.com/legal/data-processing-addendum), effective 2025-02-24                                                     |
| Retention            | API inputs and outputs are deleted within 30 days as a rule. Exceptions: enforcement of the usage policy, legal duties, other agreements. Flagged content is kept up to 2 years, classification scores up to 7 years. | [How long do you store my organization's data?](https://privacy.claude.com/en/articles/7996866-how-long-do-you-store-my-organization-s-data), dated 2026-07-01 |
| Caches               | For structured outputs only the answer schema is kept, up to 24 hours; with prompt caching, intermediate values are held in memory for the cache's lifetime.                                                          | [API and data retention](https://platform.claude.com/docs/en/manage-claude/api-and-data-retention)                                                             |
| Place                | Inference runs in any region (`global`) or in the United States only (`us`); storage is in the United States. There is no EU region.                                                                                  | [Data residency](https://platform.claude.com/docs/en/manage-claude/data-residency)                                                                             |
| Subprocessors        | Anthropic keeps its own list.                                                                                                                                                                                         | [Subprocessors](https://www.anthropic.com/subprocessors)                                                                                                       |

The longer periods of the "Covered Models" do not apply to the models Quiltor provides for
(Claude Sonnet 5.6, Claude Haiku 5.5); whoever sets another model checks the retention page.

## Protection of the account on a hosted server

- The session cookie is named `__Host-quiltor_session` and carries `Secure`.
- Writing requests must carry the `Origin` of the public address.
- Assistant jobs are limited to 20 a minute per session and 60 per address. The limit per
  address works only where `QUILTOR_TRUSTED_PROXIES` names the proxy in front.
