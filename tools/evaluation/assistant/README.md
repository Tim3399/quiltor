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
