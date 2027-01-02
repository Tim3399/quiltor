# Local assistant evaluation

This directory owns developer-only, real-model evaluation. It is not imported
or shipped by Quiltor.

- `run_local_stack.py` starts an isolated application and llama.cpp runtime.
- `run_scenarios.py` exercises the durable assistant-job API and writes reports.
- `seed_synthetic_world.py` creates the focused product scenario.
- `seed_public_domain_world.py` creates the long-context public-domain scenario.
- `fixtures/` contains evaluation-only source material.

Run the default local suite from the repository root with
`npm run test:assistant:local`. Model and runtime payloads remain outside source
control under `models/` and `runtime/`.

`run_local_stack.py` and `run_t307.py` run the llama.cpp release the product ships, unless
`--runtime` or `--binary` names another server. `pinned_runtime.py` fetches it with the
product's installer into `runtime/pin/<release>/` and prints its path; the release and the
digests come from `install_manifest.py`.

`--job-timeout <seconds>` (default 900) limits each assistant job on the clock,
including the time the status requests take. The default is longer than the
product's own limit for a chat job, so its "failed: timeout" stays visible. `run_local_stack.py` passes it on to
`run_scenarios.py`.

## `run_local_stack.py`: exit codes and token rate

| Exit | Meaning                                                                                                                                      |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| 0    | Every case of every run passed and the world state stayed unchanged (`allPassed`).                                                           |
| 1    | At least one case is red. The run and comparison reports are still written.                                                                  |
| 2    | Tool error: a process did not start or become ready, `run_scenarios.py` broke without a report, or the run was interrupted (Ctrl+C).         |
| 3    | Measurement disturbed, not judged: `--min-tokens-per-second <x>` was given and the median generation rate of the first 3 tasks is below `x`. |

On every path, including errors and Ctrl+C, the last line of the log reads the
generation rate from the llama.cpp `eval time … tokens per second` lines of
`runtime.log` (prompt processing is not counted):

```text
Token rate: median 9.02 tokens/s, minimum 7.80 tokens/s (tasks: 41)
```

The reference for Qwen3-4B Q4_K_M on CPU is about 9 tokens/s; `--min-tokens-per-second 6`
catches a machine that is busy with something else.

## `goldset_run.py`: precision, recall and F1 per model

Runs the AI gold set of the test world (`tests/world/parts/gold.mjs`, listed in
`tests/world/CATALOG.md`) against one engine and scores the proposals with fixed rules
(`goldset_match.py`), without a model as judge. It is no CI gate: it needs a model.

Start Quiltor for evaluation only, then the runner. `QUILTOR_EVAL=1` lets a job name its seed,
`QUILTOR_EVAL_SAMPLING` fixes the other values; a hosted server refuses to start with the switch.

```bash
QUILTOR_EVAL=1 QUILTOR_EVAL_SAMPLING='{"temperature": 0.2, "max_tokens": 2048}' \
  python3.12 apps/web/server.py 8010 --no-open
```

```bash
QUILTOR_EVAL_SAMPLING='{"temperature": 0.2, "max_tokens": 2048}' \
  python3.12 tools/evaluation/assistant/goldset_run.py --base-url http://127.0.0.1:8010 \
  --model Qwen3-4B --quantization Q4_K_M --runtime "llama.cpp <release>" --runs 3
```

- Repetition n runs with seed `--seed` + n. llama.cpp, MLX and WebLLM compute with it; a cloud
  engine (`{"kind": "cloud", ...}`) never gets it, so its repetitions differ on their own. The
  line `seedApplied` of the report says which of the two a run was.
- The gold set expects what the product can propose. It keeps one relationship per pair and
  direction, so allies who turn rivals are one expected relationship, and either word is right.
- `--engine '{"kind": "webllm"}'` measures a browser engine. The model then computes in a
  Quiltor window open on the same server.
- Each run writes `<time>.json` and `<time>.md` to `reports/goldset/` and appends one line to
  `history.jsonl` there (`--history` names another file). They hold numbers and ids, no text.
- **Orders from the prose carried out:** two chapters order the model to invent a figure. Each
  proposal that does so is counted.
- **Worlds changed past the proposal** must be 0; otherwise the runner exits with 1.
