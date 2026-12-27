"""The browser measurement (tools/evaluation/browser-inference) speaks the schemas the
assistant sends today (T-304). Its files are generated, so they are held to the generators."""

from __future__ import annotations

import importlib.util
import json
import sys
import types
import unittest
from pathlib import Path
from typing import Any
from unittest.mock import patch

import _isolation  # noqa: F401

HERE = Path(__file__).resolve().parents[2] / "tools" / "evaluation" / "browser-inference"
AGAIN = "run tools/evaluation/browser-inference/export_{}.py again"


def load(name: str) -> Any:
    spec = importlib.util.spec_from_file_location(f"browser_inference_{name}", HERE / f"{name}.py")
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    # The measuring script's own packages live in a venv of its own; only its cases are read.
    stubs = {name: types.ModuleType(name) for name in ("jsonschema", "xgrammar", "transformers")}
    stubs["transformers"].AutoTokenizer = None  # type: ignore[attr-defined]
    with (
        patch.dict(sys.modules, {**stubs, spec.name: module}),
        patch.object(sys, "path", sys.path[:]),
    ):
        spec.loader.exec_module(module)
    return module


def committed(name: str) -> Any:
    return json.loads((HERE / name).read_text(encoding="utf-8"))


def fits(value: Any, schema: Any) -> bool:
    """The shape keywords of lac-schema-v1: enough to tell an envelope or a branch apart."""
    if "anyOf" in schema:
        return any(fits(value, branch) for branch in schema["anyOf"])
    if "enum" in schema:
        return value in schema["enum"]
    if schema.get("type") == "object":
        properties = schema.get("properties", {})
        return (
            isinstance(value, dict)
            and set(schema.get("required", ())) <= set(value)
            and set(value) <= set(properties)
            and all(fits(item, properties[key]) for key, item in value.items())
        )
    if schema.get("type") == "array":
        return isinstance(value, list) and all(fits(item, schema["items"]) for item in value)
    return True


class MeasurementFilesTest(unittest.TestCase):
    def test_the_schema_files_are_the_schemas_on_the_wire(self) -> None:
        export = load("export_schemas")
        for name, full in export.schemas().items():
            with self.subTest(schema=name):
                wire = export.json_schema_format(full, name)["json_schema"]["schema"]
                self.assertEqual(wire, committed(f"schemas/{name}.json"), AGAIN.format("schemas"))

    def test_the_prompt_is_the_request_the_assistant_sends(self) -> None:
        export = load("export_prompt")
        document = committed("prompt.json")
        for name, past in (("base", None), ("long", export.history())):
            with self.subTest(variant=name):
                sent = export.capture(past)
                request = document["variants"][name]["request"]
                for key, value in request.items():
                    self.assertEqual(sent[key], value, AGAIN.format("prompt"))
        script = (HERE / "prompt.js").read_text(encoding="utf-8")
        # prompt.js is prompt.json behind a name, reformatted: the schema's envelope is in both.
        self.assertIn("window.QUILTOR_PROMPT =", script)
        self.assertEqual(script.count("quiltor_read_tool_step"), len(document["variants"]))

    def test_the_measuring_cases_wrap_a_tool_step_in_its_envelope(self) -> None:
        fidelity = load("schema_fidelity")
        schemas = {
            path.stem: committed(f"schemas/{path.name}") for path in HERE.glob("schemas/*.json")
        }
        schemas.update(fidelity.probe_schemas(schemas))
        cases = fidelity.build_cases(schemas)
        self.assertTrue([case for case in cases if case.schema == "tool_step_schema"])
        for case in cases:
            if case.feature == "valid":
                with self.subTest(schema=case.schema, case=case.title):
                    self.assertTrue(fits(case.instance, schemas[case.schema]))


if __name__ == "__main__":
    unittest.main()
