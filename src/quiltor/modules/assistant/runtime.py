"""Stateful lifecycle adapter and orchestrator for the local assistant model."""

from __future__ import annotations

import logging
from collections.abc import Callable
from pathlib import Path
from typing import Any

from quiltor.modules.assistant.batch import run_batches
from quiltor.modules.assistant.completion import complete_request
from quiltor.modules.assistant.config import RUNTIME_CONFIG
from quiltor.modules.assistant.extraction_run import ExtractionRun, is_cancelled, is_expected
from quiltor.modules.assistant.planner import plan
from quiltor.modules.assistant.ports import (
    AssistantProgressStore,
    AssistantReadToolExecutor,
    IncompleteInferenceResponse,
    InferenceEngine,
    InferenceValidationError,
    TokenCountCache,
)
from quiltor.modules.assistant.prompts import DEFAULT_ASSISTANT_LANGUAGE, MODEL_CONTEXT_TOKENS
from quiltor.modules.assistant.proposals import forced_proposal
from quiltor.modules.assistant.schema_check import check as check_schema
from quiltor.modules.assistant.schema_check import (
    drop_invalid_proposals,
    drop_repeated_strings,
    drop_unknown_fields,
    leading_proposals,
)

LOGGER = logging.getLogger(__name__)


class AssistantRuntime:
    """Own model lifecycle and wire pure assistant policies to runtime ports."""

    # Set per request by completion.complete_request; declared for CompletionRuntime.
    _invocation_metrics: list[dict[str, Any]]
    _extraction_context: list[Any] | None = None
    _extraction_world: dict[str, Any] | None = None
    _extraction_parts_left: int | None = None

    def __init__(
        self,
        base: Path,
        data: Path,
        inference: InferenceEngine,
        *,
        progress: AssistantProgressStore,
        read_tools: AssistantReadToolExecutor,
        token_cache: TokenCountCache,
        debug_enabled: bool = False,
    ):
        self.base, self.data = base, data
        self.inference = inference
        self.url = inference.identity
        self.progress = progress
        self.read_tools = read_tools
        self.token_cache = token_cache
        self.debug_enabled = debug_enabled

    def reload(self) -> None:
        """Retry a runtime installed after application startup."""
        self.inference.reload()

    def status(self) -> dict[str, Any]:
        return {**self.inference.status(), "contextTokens": MODEL_CONTEXT_TOKENS}

    def _invoke_with_growth(self, payload: dict[str, Any], prompt_tokens: int) -> dict[str, Any]:
        """Retry only truncated structured responses with bounded output headroom.

        An extraction part cut off at its output limit keeps the whole proposals it wrote before
        the cut (F-369-1). It is asked again with more room first, unless its list is already
        full (T-395); what it wrote stands when the longer answer is no better or never comes.
        """
        limit = getattr(payload.get("response_format"), "trim_proposals", None)

        def whole(cut: IncompleteInferenceResponse) -> list[dict[str, Any]]:
            return leading_proposals(cut.raw_content) if isinstance(limit, int) else []

        try:
            return self._invoke(payload)
        except IncompleteInferenceResponse as exc:
            kept = whole(exc)
        headroom = MODEL_CONTEXT_TOKENS - prompt_tokens - RUNTIME_CONFIG.template_reserve
        full = isinstance(limit, int) and len(kept) >= limit
        if headroom > payload["max_tokens"] and not full:
            grown = {**payload, "max_tokens": min(headroom, payload["max_tokens"] * 2)}
            try:
                return self._invoke(grown)
            except IncompleteInferenceResponse as exc:
                kept = max(kept, whole(exc), key=len)
            except Exception as exc:
                if not kept or is_cancelled(exc) or not is_expected(exc):
                    raise
        if not kept:
            raise InferenceValidationError(
                "The local model did not return a valid structured response."
            )
        return self._checked(payload, {"proposals": kept, "citations": [], "message": ""})

    def complete(
        self,
        question: str,
        manuscript: dict[str, Any],
        figures: dict[str, Any],
        history: list[dict[str, Any]] | None = None,
        chapter_ids: list[str] | None = None,
        run_batches: bool = False,
        progress_id: str | None = None,
        language: str = DEFAULT_ASSISTANT_LANGUAGE,
        mode: str = "chat",
        *,
        storyboards: dict[str, Any] | None = None,
        owner_sub: str = "",
        world_id: str = "",
        world_revision: int = 0,
        should_stop: Callable[[], bool] | None = None,
        on_part: Callable[[int, int], None] | None = None,
        run: ExtractionRun | None = None,
    ) -> dict[str, Any]:
        return complete_request(
            self,
            question,
            manuscript,
            figures,
            history,
            chapter_ids,
            run_batches,
            progress_id,
            language,
            mode,
            storyboards=storyboards,
            owner_sub=owner_sub,
            world_id=world_id,
            world_revision=world_revision,
            should_stop=should_stop,
            on_part=on_part,
            run=run,
        )

    def _run_batches(
        self,
        question: str,
        manuscript: dict[str, Any],
        figures: dict[str, Any],
        history: list[dict[str, Any]] | None,
        progress_id: str | None,
        language: str = DEFAULT_ASSISTANT_LANGUAGE,
        owner_sub: str = "",
        world_id: str = "",
        world_revision: int = 0,
        chapter_ids: list[str] | None = None,
        mode: str = "chat",
        should_stop: Callable[[], bool] | None = None,
    ) -> dict[str, Any]:
        return run_batches(
            question,
            manuscript,
            figures,
            history,
            progress_id,
            language,
            owner_sub,
            world_id,
            world_revision,
            chapter_ids=chapter_ids,
            mode=mode,
            complete=self.complete,
            progress=self.progress,
            identity=self.url,
            count_tokens=self.inference.count_tokens,
            should_stop=should_stop,
        )

    def _plan(self, question: str, context: list[Any]) -> dict[str, Any]:
        return plan(question, context, self._invoke)

    def _forced_proposal(
        self, question: str, context_json: str, figures: dict[str, Any]
    ) -> dict[str, Any] | None:
        return forced_proposal(question, context_json, figures)

    def _invoke(self, payload: dict[str, Any]) -> dict[str, Any]:
        return self._checked(payload, self.inference.invoke(payload))

    def _checked(self, payload: dict[str, Any], result: dict[str, Any]) -> dict[str, Any]:
        response_format = payload.get("response_format") or {}
        limit = getattr(response_format, "trim_proposals", None)
        metadata = result.pop("_runtime", {})
        proposals = result.get("proposals")
        # WebLLM's grammar does not hold maxItems: a part wrote more proposals than allowed
        # and failed the check (T-369). What fits is kept, the rest is dropped and counted.
        over = 0
        if isinstance(limit, int) and isinstance(proposals, list):
            over = max(0, len(proposals) - limit)
        if over:
            result = {**result, "proposals": proposals[:limit]}
        if isinstance(metadata, dict):
            getattr(self, "_invocation_metrics", []).append(
                {**metadata, "trimmedProposals": over} if over else metadata
            )
        # Every engine is checked against the original schema: the json_object fallback
        # works on a copy, so the payload here still carries it. The full schema is the
        # check_schema json_schema_format attached; the wire form lacks lengths and
        # uniqueness, so it is only the fallback for a format built by hand.
        schema = getattr(response_format, "check_schema", None)
        if schema is None:
            schema = (response_format.get("json_schema") or {}).get("schema")
        if isinstance(schema, dict):
            result = drop_repeated_strings(result, schema)
            # Only an extraction part is repaired; chat and planner replies fail as a whole.
            extraction = isinstance(limit, int)
            original = result.get("proposals")
            if extraction:
                result = drop_unknown_fields(result, schema)
            violations = check_schema(result, schema)
            if violations and extraction and isinstance(original, list):
                # One broken proposal costs itself and what hangs on it, not the part (T-414).
                result, dropped = drop_invalid_proposals(result, violations, original)
                if dropped:
                    LOGGER.warning(
                        "assistant: dropped invalid proposals: %s", ", ".join(map(str, dropped))
                    )
                    violations = check_schema(result, schema)
            if violations:
                raise InferenceValidationError(f"schema: {violations[0]}")
        return result

    def close(self) -> None:
        self.inference.close()
