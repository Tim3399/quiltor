# Self-hosted web target

Status: **supported**. The repository `Dockerfile` is the build entrypoint and
the digest-bound image is the publication artifact. Release builds use only a
unique run/attempt/SHA hand-off tag; the authorized publish workflow promotes
the verified digest to the public version and `latest` tags together. Deployment-specific
configuration stays outside the image. Reverse-proxy examples live in `proxy/`;
the independently deployable backup endpoint lives under `services/backup-server/`.

Configuration is environment variables, documented in `docs/operations/installation.md`
("Docker and web demo"), `docs/assistant.md` (external AI endpoint) and `.env.example`. A hosted instance signs people in with
Keycloak (realm `quiltor`, client scope `quiltor-roles` for the flat `roles` claim); the AI
assistant is for accounts with `QUILTOR_PREMIUM_ROLE` (default `premium`), with at most
`QUILTOR_ASSISTANT_MAX_OPEN_JOBS` open jobs each (default 3). Limits, blocks and prices of
the server engine per account and host come from the JSON file named by
`QUILTOR_ASSISTANT_LIMITS_FILE` (example: `assistant-limits.example.json`; unset: nothing is
limited and calls are recorded at cost 0; missing or invalid at start: the server engine is
refused until the file is valid). The operator report of that usage (top accounts, today,
the period per model, accounts above 50 % of their month limit) runs inside the container,
read-only: `docker compose exec quiltor python3 -m quiltor.hosts.cli.usage_report`.
Restoring the data folder from an older backup winds the usage ledger back with it; see
"Usage report" in `docs/operations/installation.md`. An external OpenAI-compatible
provider is set with `QUILTOR_AI_URL`, `QUILTOR_AI_KEY` or `QUILTOR_AI_KEY_FILE` and
`QUILTOR_AI_MODEL_NAME`.

For Claude set `QUILTOR_AI_PROVIDER=anthropic`, `QUILTOR_AI_MODEL_NAME` (e.g.
`claude-sonnet-5-6`), `QUILTOR_AI_KEY_FILE` (the key, as a Docker secret) and a limits file with
a price for the model; `QUILTOR_AI_EFFORT` is optional (default `medium`). In
`docker-compose.yml`, uncomment the `QUILTOR_AI_MODEL_NAME` line. Check it with one
small, billed call: `docker compose exec quiltor python3 -m quiltor.hosts.cli.usage_probe`.
Details: "Claude as the server engine" in `docs/assistant.md`.
