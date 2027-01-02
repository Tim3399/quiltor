"""Self-check of the gold part against the product and the matcher (T-289).

Reads one language's gold part as JSON from stdin: what `export.mjs --format gold` prints, and
the entries of the gold part. Each measured task gets a perfect answer, the world's own entries
as proposals. The answer goes through the product's own resolution (`resolve_proposals`) into the
task's measurement world, as a model's answer does, and only what comes out is scored. Prints, per
task and category, the F1 as JSON; world.test.mjs asserts 1.0 everywhere. An expectation that the
product never lets through turns that red: no model could meet it (F-289s1-1).

The expectations go through the runner's own adaptation (`goldset_run.build_tasks`).
"""

import importlib.util
import json
import sys
from pathlib import Path

from quiltor.modules.assistant.proposal_resolution import resolve_proposals

RUNNER = Path(__file__).resolve().parents[2] / "tools/evaluation/assistant/goldset_run.py"
_spec = importlib.util.spec_from_file_location("goldset_run", RUNNER)
assert _spec is not None and _spec.loader is not None
run = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(run)

dump = json.loads(sys.stdin.buffer.read().decode("utf-8"))
gold = dump["evaluation"]["gold"]
nodes = {node["id"]: node for node in dump["nodes"]}
edges = {edge["id"]: edge for edge in dump["edges"]}
moments = {moment["id"]: moment for moment in dump["timeline"]}
presence = {entry["id"]: entry for entry in dump["presence"]}


def own_entries_as_proposals(entries):
    proposals = []
    for entry in entries:
        if entry["category"] in run.ELEMENT_CATEGORIES:
            # A figure only the notes name is no element of the world and has no `ref`.
            node = nodes.get(entry.get("ref"))
            name = node["name"] if node else entry["names"].split("|")[0]
            proposals.append(
                {
                    "kind": "create_element",
                    "tempId": f"new:{entry.get('ref', entry['id'])}",
                    "element": {"type": entry["type"], "name": name, "label": "", "sub": ""},
                }
            )
    for entry in entries:
        ref = entry.get("ref")
        if entry["category"] == "relation":
            edge = edges[ref]
            proposals.append(
                {
                    "kind": "create_relationship",
                    "relationship": {
                        "from": f"new:{edge['from']}",
                        "to": f"new:{edge['to']}",
                        "label": edge["label"],
                        "directed": edge["directed"],
                        "relationshipKind": "general",
                    },
                }
            )
        elif entry["category"] == "event":
            moment = moments[ref]
            proposals.append(
                {
                    "kind": "create_timeline_moment",
                    "tempId": f"new:{ref}",
                    "moment": {
                        "title": moment["title"],
                        "note": moment.get("note", ""),
                        **({"date": moment["date"]} if moment.get("date") else {}),
                    },
                }
            )
        elif entry["category"] == "presence":
            row = presence[ref]
            proposals.append(
                {
                    "kind": "set_presence",
                    "elementId": f"new:{row['elementId']}",
                    "placeId": f"new:{row['placeId']}",
                    "momentId": f"new:{row['momentId']}",
                }
            )
    return proposals


def resolved(task, proposals):
    """What the product hands on of an answer, for an extraction and for a question alike."""
    extraction = task["kind"] == "extract"
    question = "" if extraction else run.MISSING_QUESTION[dump["lang"]]
    result = resolve_proposals(
        proposals, task["world"]["figures"], question, keep_ambiguous=extraction
    )
    return result.proposals


report = {}
for task in run.build_tasks(dump):
    if not task["gold"]:
        continue
    entries = [
        entry
        for entry in gold
        if entry["task"] == task["kind"] and entry.get("chapterId", "") == task["chapterId"]
    ]
    result = run.match_task(task, resolved(task, own_entries_as_proposals(entries)))
    per_category = run.run_metrics([result], [task])["perCategory"]
    report[task["id"]] = {
        category: per_category[category]["f1"]
        for category in run.CATEGORIES
        if any(result["counts"][category].values())
    }
print(json.dumps(report))
