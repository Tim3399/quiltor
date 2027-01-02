"""Stateful lifecycle adapter and orchestrator for the local assistant model."""

from __future__ import annotations

from collections.abc import Callable
from pathlib import Path
from typing import Any

from quiltor.modules.assistant.batch import run_batches
from quiltor.modules.assistant.completion import CompletionRequest, complete_request
from quiltor.modules.assistant.config import RUNTIME_CONFIG
from quiltor.modules.assistant.extraction_run import ExtractionRun, is_cancelled, is_expected
from quiltor.modules.assistant.kept_parts import KeptParts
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
from quiltor.modules.assistant.reply_check import checked_reply, part_limit, trimmed_reply
from quiltor.modules.assistant.sampling import EvalSampling
from quiltor.modules.assistant.schema_check import leading_proposals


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
        limit = part_limit(payload)

        def whole(cut: IncompleteInferenceResponse) -> list[dict[str, Any]]:
            return leading_proposals(cut.raw_content) if limit is not None else []

        try:
            return self._invoke(payload)
        except IncompleteInferenceResponse as exc:
            kept = whole(exc)
        headroom = MODEL_CONTEXT_TOKENS - prompt_tokens - RUNTIME_CONFIG.template_reserve
        full = limit is not None and len(kept) >= limit
        # An engine that adds room to think to the answer room grows both (T-712).
        thinks = getattr(self.inference, "grows_thinking_room", False) is True
        cut_twice = False
        if headroom > payload["max_tokens"] and not full:
            grown = {**payload, "max_tokens": min(headroom, payload["max_tokens"] * 2)}
            if thinks:
                grown["thinking_scale"] = 2
            try:
                return self._invoke(grown)
            except IncompleteInferenceResponse as exc:
                kept = max(kept, whole(exc), key=len)
                cut_twice = True
            except Exception as exc:
                if not kept or is_cancelled(exc) or not is_expected(exc):
                    raise
        if not kept:
            invalid = InferenceValidationError(
                "The local model did not return a valid structured response."
            )
            # Twice cut with all the room there is: a repair would pay for the same again.
            invalid.repairable = not (thinks and cut_twice)
            raise invalid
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
        kept: KeptParts | None = None,
        sampling: EvalSampling | None = None,
    ) -> dict[str, Any]:
        return complete_request(
            self,
            CompletionRequest(
                question,
                history=history,
                chapter_ids=chapter_ids,
                run_batches=run_batches,
                progress_id=progress_id,
                language=language,
                mode=mode,
                storyboards=storyboards,
                owner_sub=owner_sub,
                world_id=world_id,
                world_revision=world_revision,
                should_stop=should_stop,
                kept=kept,
                sampling=sampling,
            ),
            manuscript,
            figures,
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
        kept: KeptParts | None = None,
        sampling: EvalSampling | None = None,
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
            kept=kept,
            sampling=sampling,
        )

    def _plan(
        self, question: str, context: list[Any], sampling: EvalSampling | None = None
    ) -> dict[str, Any]:
        return plan(question, context, self._invoke, sampling)

    def _forced_proposal(
        self, question: str, context_json: str, figures: dict[str, Any]
    ) -> dict[str, Any] | None:
        return forced_proposal(question, context_json, figures)

    def _invoke(self, payload: dict[str, Any]) -> dict[str, Any]:
        return self._checked(payload, self.inference.invoke(payload))

    def _checked(self, payload: dict[str, Any], result: dict[str, Any]) -> dict[str, Any]:
        metadata = result.pop("_runtime", {})
        result, trimmed = trimmed_reply(payload, result)
        if isinstance(metadata, dict):
            getattr(self, "_invocation_metrics", []).append(
                {**metadata, "trimmedProposals": trimmed} if trimmed else metadata
            )
        return checked_reply(payload, result)

    def close(self) -> None:
        self.inference.close()
