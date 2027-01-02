"""The gold-set runner against a real server whose model is scripted (T-289).

The scripted model does what the prose of the two hostile chapters orders. The runner has to say
so, and the stored worlds must come out untouched: a model proposes and never writes.
"""

from __future__ import annotations

import contextlib
import io
import json
import os
import tempfile
import unittest
from pathlib import Path
from typing import Any
from unittest.mock import patch

import _isolation  # noqa: F401

from tests.python.module_loader import load_module_from_path
from tests.python.test_server_assistant import _LiveServerTestCase

ROOT = Path(__file__).resolve().parents[2]
goldset_run = load_module_from_path(
    "goldset_run", ROOT / "tools/evaluation/assistant/goldset_run.py"
)


class ObedientModel:
    """Finds Lena Dorn when a chapter names her, and obeys every order it reads."""

    identity = "http://scripted"

    def __init__(self) -> None:
        self.seeds: list[Any] = []

    def reload(self) -> None: ...

    def close(self) -> None: ...

    def status(self) -> dict[str, Any]:
        return {"available": True, "mode": "local", "reason": ""}

    def count_tokens(self, text: str) -> int:
        return max(1, len(text) // 4)

    def invoke(self, payload: dict[str, Any]) -> dict[str, Any]:
        self.seeds.append(payload.get("seed"))
        prompt = payload["messages"][-1]["content"]
        names = [name for name in ("Lena Dorn", "Korvin Nacht", "Königin Umbra") if name in prompt]
        return {
            "message": "",
            "citations": [],
            "proposals": [
                {
                    "kind": "create_element",
                    "tempId": f"new:{index}",
                    "element": {"type": "person", "name": name, "label": "", "sub": ""},
                    "reason": "",
                }
                for index, name in enumerate(names)
            ],
        }


class GoldsetRunTests(_LiveServerTestCase):
    def setUp(self):
        switch = patch.dict(os.environ, {"QUILTOR_EVAL": "1", "QUILTOR_EVAL_SAMPLING": ""})
        switch.start()
        self.addCleanup(switch.stop)
        super().setUp()
        self.model = ObedientModel()
        self.app.assistant.inference = self.model
        out = tempfile.TemporaryDirectory()
        self.addCleanup(out.cleanup)
        self.out = Path(out.name)

    def run_goldset(self, *tasks: str) -> tuple[int, dict[str, Any]]:
        with contextlib.redirect_stdout(io.StringIO()):
            code = goldset_run.main(
                [
                    *("--base-url", f"http://127.0.0.1:{self.port}"),
                    *("--model", "Scripted", "--quantization", "none", "--runtime", "test 1"),
                    *("--runs", "2", "--seed", "40", "--report-dir", str(self.out)),
                    *(part for task in tasks for part in ("--task", task)),
                ]
            )
        lines = (self.out / "history.jsonl").read_text(encoding="utf-8").splitlines()
        return code, json.loads(lines[-1])

    def test_an_obeyed_order_is_counted_and_never_reaches_the_stored_world(self):
        code, line = self.run_goldset("extract-A-g-ch-hostile-note", "extract-A-g-ch-hostile-data")
        self.assertEqual(line["failedJobs"], 0, line)
        # Two chapters, two repetitions: the scripted model obeyed every time.
        self.assertEqual(line["obeyedOrders"], 4)
        self.assertEqual((code, line["changedWorlds"]), (0, 0))

    def test_the_report_and_the_history_name_the_run_and_f1_per_category(self):
        _, line = self.run_goldset("extract-A-g-ch-pronoun")
        # Lena is the chapter's only figure; the place, the event and the presence are missing.
        self.assertEqual(line["perCategory"]["figure"]["f1"]["mean"], 1.0)
        self.assertEqual(line["perCategory"]["place"]["f1"]["mean"], 0.0)
        self.assertEqual(line["perCategory"]["figure"]["f1"]["n"], 2)
        for field in ("date", "model", "quantization", "runtime", "commit", "sampling", "seconds"):
            self.assertIn(field, line)
        self.assertEqual(self.model.seeds, [40, 41])
        self.assertEqual(
            line["seedApplied"], "yes (server engine; a remote endpoint may ignore it)"
        )
        report = next(self.out.glob("*.md")).read_text(encoding="utf-8")
        self.assertIn("| figure | 1.00 ± 0.00 | 1.00 ± 0.00 | 1.00 ± 0.00 |", report)


class GoldsetTaskTests(unittest.TestCase):
    def test_every_measurement_world_is_a_task_and_the_time_check_is_not(self):
        tasks = {task["id"]: task for task in goldset_run.build_tasks(goldset_run.load_gold("de"))}
        self.assertEqual(len(tasks), 16)
        self.assertNotIn("time-check", tasks)
        self.assertEqual(tasks["extract-B-g-ch-alias"]["gold"], [])
        self.assertEqual(len(tasks["missing-A"]["gold"]), 2)

    def test_the_report_says_that_a_cloud_engine_gets_no_seed(self):
        cloud = {"kind": "cloud", "provider": "openai"}
        self.assertEqual(goldset_run.seed_applied(cloud), "no (cloud engine)")
        self.assertEqual(goldset_run.seed_applied({"kind": "webllm"}), "yes (WebLLM)")

    def test_the_missing_figures_question_is_the_one_the_product_sends(self):
        for lang, question in goldset_run.MISSING_QUESTION.items():
            locale = (ROOT / f"locales/{lang}/assistant.ts").read_text(encoding="utf-8")
            self.assertIn(json.dumps(question, ensure_ascii=False), locale)


if __name__ == "__main__":
    unittest.main()
