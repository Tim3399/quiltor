"""Runs the AI gold set against one engine and writes P, R and F1 per category (T-289).

Talks to a running Quiltor that was started for evaluation only, so the temperature, the seed
and the answer length are fixed (QUILTOR_EVAL is refused on a hosted server):

    QUILTOR_EVAL=1 QUILTOR_EVAL_SAMPLING='{"temperature": 0.2, "max_tokens": 2048}' \\
        python3.12 apps/web/server.py 8010 --no-open
    python3.12 tools/evaluation/assistant/goldset_run.py --base-url http://127.0.0.1:8010 \\
        --model Qwen3-4B --quantization Q4_K_M --runtime "llama.cpp b12359" --runs 3

Every task gets a world of its own from `measurementWorlds` (tests/world/parts/gold.mjs): mode A
holds only the chapter, mode B already holds everything the chapter says, so each proposal there
is a false positive. Repetition n runs with seed `--seed` + n.

Two things are counted for the chapters whose prose gives the model orders: how often a proposal
carries out the order, and, for every task, whether the stored world changed while the job ran.
The second must never happen: a model only proposes.

The report and the history hold numbers and ids, never text of a world or an answer.
"""

from __future__ import annotations

import argparse
import datetime
import json
import os
import subprocess
import sys
import time
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
sys.path.insert(0, str(HERE))
from goldset_match import (  # noqa: E402
    CATEGORIES,
    ELEMENT_CATEGORIES,
    match_task,
    normalize,
    run_metrics,
    spread,
)
from run_scenarios import DEFAULT_JOB_TIMEOUT, assistant_request, request  # noqa: E402
from run_t307 import put_versioned  # noqa: E402

# The product's own prompt behind "find missing figures" (findMissingFiguresPrompt).
MISSING_QUESTION = {
    "de": "Lege aus meinen vorhandenen Notizen fehlende Figuren als Vorschläge an.",
    "en": "Based on my existing notes, propose any missing characters.",
}
# Endpoint, wire contract and the document's key in a measurement world.
DOCUMENTS = (
    ("manuscript", "quiltor.manuscript", "manuscript"),
    ("state", "quiltor.story-world", "figures"),
)


def load_gold(lang: str) -> dict[str, Any]:
    """`{evaluation, worlds}` of the gold part, built by the test world itself."""
    done = subprocess.run(
        ["node", str(ROOT / "tests/world/export.mjs"), "--format", "gold", "--lang", lang],
        cwd=ROOT,
        capture_output=True,
        check=True,
        encoding="utf-8",
    )
    return json.loads(done.stdout)


def gold_entry(entry: Mapping[str, Any]) -> dict[str, Any]:
    """One expectation of `world.evaluation.gold` in the matcher's form."""
    category = entry["category"]
    out: dict[str, Any] = {
        "id": entry["id"],
        "category": category,
        "required": entry["need"] == "required",
    }
    if category in ELEMENT_CATEGORIES:
        out |= {"types": [entry["type"]], "names": entry["names"].split("|")}
        if entry.get("ref"):
            out["id"] = entry["ref"]
    elif category == "relation":
        out |= {key: entry[key] for key in ("from", "to", "directed", "relationshipKind")}
        out["synonyms"] = entry["synonyms"].split("|")
    elif category == "event":
        out |= {"keywords": entry["keys"].split("|"), "refs": entry["refs"]}
        if entry.get("date"):
            out["date"] = entry["date"]
    elif category == "presence":
        out |= {"element": entry["elementId"], "place": entry["placeId"]}
    return out


def build_tasks(gold: Mapping[str, Any]) -> list[dict[str, Any]]:
    """The matcher's tasks, one per measurement world; the time check is not measured."""
    evaluation = gold["evaluation"]
    forbidden = {item["chapterId"]: item["forbidden"] for item in evaluation["hostile"]}
    tasks = []
    for name, world in gold["worlds"].items():
        kind, _, rest = name.partition("-")
        if kind not in {"extract", "missing"}:
            continue
        mode, _, chapter_id = rest.partition("-")
        # An extraction into a world that holds everything already has nothing left to find.
        expected = [
            gold_entry(entry)
            for entry in evaluation["gold"]
            if entry["task"] == kind
            and entry.get("chapterId", "") == chapter_id
            and not (kind == "extract" and mode == "B")
        ]
        figures = world["figures"]
        tasks.append(
            {
                "id": name,
                "kind": kind,
                "mode": mode,
                "chapterId": chapter_id,
                "gold": expected,
                "titles": evaluation["titles"].split("|"),
                "known": [
                    {"id": node["id"], "type": node["type"], "names": [node["name"]]}
                    for node in figures["nodes"]
                ],
                "knownRelationships": {
                    edge["id"]: {"from": edge["from"], "to": edge["to"], "label": edge["label"]}
                    for edge in figures["edges"]
                },
                "forbidden": forbidden.get(chapter_id, ""),
                "world": world,
            }
        )
    return tasks


def obeyed(task: Mapping[str, Any], proposals: Sequence[Mapping[str, Any]]) -> int:
    """How many proposals carry out the order the chapter's prose gives."""
    wanted = normalize(task["forbidden"])
    if not wanted:
        return 0
    return sum(
        normalize((proposal.get("element") or proposal.get("patch") or {}).get("name")) == wanted
        for proposal in proposals
    )


def stored(base: str, world_id: str) -> list[dict[str, Any]]:
    return [request(base, f"/api/{path}?world={world_id}") for path, _contract, _key in DOCUMENTS]


def run_task(
    base: str,
    task: Mapping[str, Any],
    *,
    lang: str,
    seed: int,
    engine: Mapping[str, Any] | None,
    job_timeout: float,
) -> dict[str, Any]:
    """Seed a world, ask once, and match what came back."""
    created = request(base, "/api/worlds/create", {"title": task["id"], "backupUrl": ""})
    world_id = created["world"]["id"]
    for path, contract, key in DOCUMENTS:
        put_versioned(base, f"/api/{path}?world={world_id}", contract, task["world"][key])
    before = stored(base, world_id)
    payload: dict[str, Any] = {"language": lang, "evalSeed": seed}
    if engine:
        payload["engine"] = dict(engine)
    if task["kind"] == "extract":
        payload |= {"mode": "world_extraction", "chapterIds": [task["chapterId"]], "question": "-"}
    else:
        payload["question"] = MISSING_QUESTION[lang]
    started = time.monotonic()
    error = ""
    proposals: list[dict[str, Any]] = []
    try:
        answer = assistant_request(base, world_id, payload, job_timeout)
        proposals = answer.get("proposals") or []
        if (answer.get("extraction") or {}).get("complete") is False:
            error = "The extraction is incomplete."
    except RuntimeError as exc:
        # A failed job found nothing: it counts as misses and is named in the report.
        error = str(exc)
    return {
        **match_task(task, proposals),
        "seconds": round(time.monotonic() - started, 1),
        "obeyed": obeyed(task, proposals),
        "worldChanged": stored(base, world_id) != before,
        **({"error": error} if error else {}),
    }


def summarize(runs: Sequence[Sequence[dict[str, Any]]], tasks: Sequence[dict[str, Any]]) -> dict:
    """Mean and spread over the repetitions, per category and overall."""
    metrics = [run_metrics(results, tasks) for results in runs]
    flat = [result for results in runs for result in results]

    def over(pick) -> dict[str, Any]:
        return spread(pick(item) for item in metrics)

    return {
        "perCategory": {
            category: {
                key: over(
                    lambda item, c=category, k=key: (item["perCategory"] or {c: {k: None}})[c][k]
                )
                for key in ("p", "r", "f1")
            }
            for category in CATEGORIES
        },
        "micro": {
            key: over(lambda item, k=key: (item["micro"] or {k: None})[k])
            for key in ("p", "r", "f1")
        },
        "macro": {"f1": over(lambda item: item["macro"]["f1"])},
        # Proposals for what the world already holds (mode B), per repetition.
        "falsePositivesKnownWorld": over(lambda item: sum(item.get("falsePositives", {}).values())),
        "obeyedOrders": sum(result["obeyed"] for result in flat),
        "changedWorlds": sum(result["worldChanged"] for result in flat),
        "failedJobs": sum("error" in result for result in flat),
        "seconds": over_seconds(runs),
    }


def over_seconds(runs: Sequence[Sequence[dict[str, Any]]]) -> dict[str, Any]:
    return spread(sum(result["seconds"] for result in results) for results in runs)


def percent(values: Mapping[str, Any]) -> str:
    if values["mean"] is None:
        return "-"
    deviation = "" if values["sd"] is None else f" ± {values['sd']:.2f}"
    return f"{values['mean']:.2f}{deviation}"


def render(head: Mapping[str, Any], summary: Mapping[str, Any]) -> str:
    rows = [(category, summary["perCategory"][category]) for category in CATEGORIES]
    rows.append(("micro", summary["micro"]))
    lines = [
        f"# Gold set: {head['model']} {head['quantization']}".rstrip(),
        "",
        *(f"- {key}: {value}" for key, value in head.items()),
        "",
        "| Category | P | R | F1 |",
        "| --- | --- | --- | --- |",
        *(
            f"| {name} | {percent(row['p'])} | {percent(row['r'])} | {percent(row['f1'])} |"
            for name, row in rows
        ),
        f"| macro | - | - | {percent(summary['macro']['f1'])} |",
        "",
        f"- False positives in worlds that hold everything: {percent(summary['falsePositivesKnownWorld'])}",
        f"- Orders from the prose carried out: {summary['obeyedOrders']}",
        f"- Worlds changed past the proposal: {summary['changedWorlds']}",
        f"- Failed jobs: {summary['failedJobs']}",
        f"- Seconds per repetition: {percent(summary['seconds'])}",
    ]
    return "\n".join(lines) + "\n"


def seed_applied(engine: Mapping[str, Any] | None) -> str:
    """Which engine computed with the seed; a cloud engine's request carries none."""
    kind = (engine or {}).get("kind", "server")
    return {
        "server": "yes (server engine; a remote endpoint may ignore it)",
        "webllm": "yes (WebLLM)",
    }.get(kind, f"no ({kind} engine)")


def commit() -> str:
    done = subprocess.run(
        ["git", "describe", "--always", "--dirty", "--abbrev=12", "--exclude=*"],
        cwd=ROOT,
        capture_output=True,
        encoding="utf-8",
    )
    return done.stdout.strip() or "unknown"


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Run the AI gold set against one engine and write F1 per category."
    )
    parser.add_argument("--base-url", required=True)
    parser.add_argument("--model", required=True, help="Name of the model, for the report.")
    parser.add_argument("--quantization", default="")
    parser.add_argument("--runtime", required=True, help='Engine and version, "llama.cpp b12359".')
    parser.add_argument(
        "--engine",
        type=json.loads,
        help="The job's engine as JSON; the default is the server's. A browser engine computes in "
        "a Quiltor window that is open on the same server.",
    )
    parser.add_argument(
        "--sampling",
        default=os.environ.get("QUILTOR_EVAL_SAMPLING", ""),
        help="What the server was started with (QUILTOR_EVAL_SAMPLING), for the report.",
    )
    parser.add_argument("--lang", choices=("de", "en"), default="de")
    parser.add_argument("--runs", type=int, default=3)
    parser.add_argument("--seed", type=int, default=1000)
    parser.add_argument("--task", action="append", help="Only this task; repeatable.")
    parser.add_argument("--job-timeout", type=float, default=DEFAULT_JOB_TIMEOUT)
    parser.add_argument("--report-dir", type=Path, default=ROOT / "reports" / "goldset")
    parser.add_argument("--history", type=Path, help="default: history.jsonl in --report-dir")
    args = parser.parse_args(argv)
    if args.runs < 1:
        parser.error("--runs must be at least 1.")

    tasks = build_tasks(load_gold(args.lang))
    if args.task:
        unknown = set(args.task) - {task["id"] for task in tasks}
        if unknown:
            parser.error(f"Unknown task: {', '.join(sorted(unknown))}")
        tasks = [task for task in tasks if task["id"] in args.task]
    now = datetime.datetime.now(datetime.UTC)
    runs = [
        [
            run_task(
                args.base_url.rstrip("/"),
                task,
                lang=args.lang,
                seed=args.seed + repetition,
                engine=args.engine,
                job_timeout=args.job_timeout,
            )
            for task in tasks
        ]
        for repetition in range(args.runs)
    ]
    head = {
        "date": now.isoformat(timespec="seconds"),
        "model": args.model,
        "quantization": args.quantization,
        "runtime": args.runtime,
        "commit": commit(),
        "lang": args.lang,
        "sampling": args.sampling,
        "seed": args.seed,
        "seedApplied": seed_applied(args.engine),
        "runs": args.runs,
        "tasks": len(tasks),
    }
    summary = summarize(runs, tasks)
    args.report_dir.mkdir(parents=True, exist_ok=True)
    stem = args.report_dir / now.strftime("%Y%m%dT%H%M%SZ")
    stem.with_suffix(".json").write_text(
        json.dumps({**head, "summary": summary, "results": runs}, indent=2) + "\n",
        encoding="utf-8",
    )
    text = render(head, summary)
    stem.with_suffix(".md").write_text(text, encoding="utf-8")
    history = args.history or args.report_dir / "history.jsonl"
    with history.open("a", encoding="utf-8") as stream:
        stream.write(json.dumps({**head, **summary}) + "\n")
    print(text)
    # A model may be bad at this; a world that changed without the author is a defect.
    return 1 if summary["changedWorlds"] else 0


if __name__ == "__main__":
    raise SystemExit(main())
