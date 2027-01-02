"""Quiltor's web server with a fake outside provider, for assistant-server-consent.spec.ts (T-713).

The engine that would call the provider is replaced in this process, so no key exists and no
request leaves the machine. It answers every question with the same sentence.

    python consent_server.py <apps/web/server.py arguments ...>
"""

from __future__ import annotations

import runpy
import sys
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[3]


class FakeProvider:
    identity = "fake-provider"

    def reload(self) -> None:
        pass

    def status(self) -> dict[str, Any]:
        return {"available": True, "mode": "external", "reason": ""}

    def invoke(self, payload: dict[str, Any]) -> dict[str, Any]:
        reply = {"message": "Mara lebt am Hafen.", "citations": [], "proposals": []}
        schema = payload.get("response_format", {}).get("json_schema", {}).get("name")
        return (
            {"step": {"action": "final", "final": reply}} if "read_tool" in str(schema) else reply
        )

    def count_tokens(self, text: str) -> int:
        return max(1, len(text) // 4)

    def close(self) -> None:
        pass


if __name__ == "__main__":
    sys.path.insert(0, str(ROOT / "src"))
    from quiltor.bootstrap import web

    build = web.build_assistant_services

    def build_with_fake_provider(**arguments: Any) -> Any:
        return build(**{**arguments, "inference": FakeProvider()})

    web.build_assistant_services = build_with_fake_provider
    runpy.run_path(str(ROOT / "apps" / "web" / "server.py"), run_name="__main__")
