#!/usr/bin/env python3
"""
MLX bridge server for Quiltor's local assistant on Apple Silicon.

Loads an MLX model and speaks the small OpenAI-compatible slice of HTTP that
src/quiltor/infrastructure/inference/shared/contract.py sends: GET /health, POST /v1/chat/completions
with response_format-constrained JSON output, and POST /tokenize (mirrors
llama.cpp server's own /tokenize endpoint, {"content": str} ->
{"tokens": [...]}) so callers can get an exact token count from this model's
real tokenizer instead of estimating. This is not a general-purpose
inference server -- only the surface Quiltor actually uses is implemented;
anything else gets a 400.

Runs inside runtime/mlx-venv, a dedicated virtualenv created by
src/quiltor/infrastructure/inference/installer.py (`quiltor install`, the assistant in the app, or
`python3 -m quiltor.infrastructure.inference.installer --runtime mlx` directly).
It is spawned as a subprocess by
src/quiltor/infrastructure/inference/runtimes/mlx.py, the same way llama-server is spawned by
src/quiltor/infrastructure/inference/runtimes/llamacpp.py -- src/quiltor/modules/assistant.py never imports
mlx/mlx_lm/llguidance directly, so a Windows/Linux install of Quiltor never
needs them.

Usage:
    python3 src/quiltor/resources/sidecars/inference/mlx/bridge.py --model /path/to/mlx/model/dir --port 11435

The runtime starts the bridge with the Hub switched off (SIDECAR_ENV in runtimes/mlx.py). A start
by hand does not set that: put USE_HUB_KERNELS=0 DISABLE_KERNEL_MAPPING=1 HF_HUB_OFFLINE=1 before
the command.
"""

# Optional platform imports cannot resolve where the type check runs: runs only inside the MLX sidecar venv (llguidance, mlx, mlx_lm).
# pyright: reportMissingImports=false

from __future__ import annotations

import argparse
import hashlib
import hmac
import io
import json
import os
import sys
import threading
import time
import uuid
from contextlib import suppress
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, cast

STATE: dict[str, Any] = {
    "ready": False,
    "error": None,
    "model": None,
    "tokenizer": None,
    "ll_tokenizer": None,
}
GENERATION_LOCK = threading.Lock()
GRAMMAR_CACHE: dict[str, Any] = {}
MAX_PROMPT_TOKENS = 7000
# The model name echoed when a request names none (a request without one is refused, but
# run_completion is also called directly).
DEFAULT_MODEL = "mlx-bridge"
# The largest request body read. Quiltor's own requests are a few hundred kilobytes at most.
MAX_REQUEST_BYTES = 16 * 1024 * 1024
CHAT_ROLES = frozenset({"system", "user", "assistant", "tool", "developer"})
SCHEMA_PARAM = "response_format.json_schema.schema"


class BridgeRequestError(Exception):
    """A request the bridge refuses, with everything the error envelope (contract 3.1) needs."""

    status = 400
    code = "invalid_request"
    error_type = "invalid_request_error"

    def __init__(self, message: str, param: str | None = None) -> None:
        super().__init__(message)
        self.message = message
        self.param = param


class InvalidRequestError(BridgeRequestError):
    pass


class ContextTooLargeError(BridgeRequestError):
    code = "context_too_large"

    def __init__(self, message: str) -> None:
        super().__init__(message, param="messages")


class SchemaRequiredError(BridgeRequestError):
    def __init__(self) -> None:
        super().__init__(f"{SCHEMA_PARAM} is required", param=SCHEMA_PARAM)


class InvalidSchemaError(BridgeRequestError):
    def __init__(self, detail: str) -> None:
        super().__init__(f"invalid schema: {detail}", param=SCHEMA_PARAM)


class RequestTooLargeError(BridgeRequestError):
    status = 413
    code = "too_large"


def _resolve_apply_bitmask() -> Any:
    # Resolved once, at model-load time, not per token: SchemaProcessor is
    # invoked on every generated token, and re-resolving which bitmask
    # applier to use on every single call would mean a repeated
    # sys.modules lookup thousands of times per reply for no benefit --
    # this process only ever runs inside the MLX venv where these
    # packages are guaranteed present.
    try:
        from llguidance.mlx import apply_token_bitmask as metal_apply
    except Exception:  # noqa: BLE001 - the Metal kernel module is optional
        metal_apply = None

    def apply(logits: Any, bitmask: Any) -> Any:
        if metal_apply is not None:
            with suppress(Exception):
                return metal_apply(logits, bitmask)
        # Falls back to the pure-numpy path if the Metal kernel module is
        # ever unavailable or incompatible with the installed MLX build --
        # slower, but correct, and it keeps the assistant working instead
        # of hard-failing on an internal implementation detail. This path
        # is exceptional, so its imports stay lazy here.
        import mlx.core as mx
        import numpy as np

        masked = np.array(logits, copy=True)
        masked[np.array(bitmask) == 0] = -np.inf
        return mx.array(masked)

    return apply


def load_model(model_dir: str) -> None:
    try:
        import llguidance.hf
        import mlx.core as mx
        from llguidance import LLMatcher, LLTokenizer
        from llguidance.numpy import allocate_token_bitmask, fill_next_token_bitmask
        from mlx_lm import load, stream_generate
        from mlx_lm.sample_utils import make_sampler

        model, tokenizer = load(model_dir)
        ll_tokenizer = llguidance.hf.from_tokenizer(
            tokenizer._tokenizer, slices=LLTokenizer.json_slices()
        )
        STATE.update(
            model=model,
            tokenizer=tokenizer,
            ll_tokenizer=ll_tokenizer,
            LLMatcher=LLMatcher,
            stream_generate=stream_generate,
            make_sampler=make_sampler,
            seed_random=mx.random.seed,
            allocate_token_bitmask=allocate_token_bitmask,
            fill_next_token_bitmask=fill_next_token_bitmask,
            apply_bitmask=_resolve_apply_bitmask(),
            ready=True,
        )
        print(f"MLX bridge: model loaded from {model_dir}", flush=True)
    except Exception as exc:  # noqa: BLE001 -- report every failure mode to the log, never crash silently
        STATE["error"] = str(exc)
        print(f"MLX bridge: failed to load model: {exc}", flush=True)


class SchemaProcessor:
    def __init__(self, matcher: Any, vocab_size: int, prompt_len: int):
        self.matcher = matcher
        self.prompt_len = prompt_len
        self.consumed = prompt_len
        self.bitmask = STATE["allocate_token_bitmask"](1, vocab_size)

    def __call__(self, tokens: Any, logits: Any) -> Any:
        n = tokens.size
        if n > self.consumed:
            for token_id in tokens[self.consumed : n].tolist():
                if not self.matcher.consume_token(token_id):
                    raise RuntimeError(self.matcher.get_error())
            self.consumed = n
        STATE["fill_next_token_bitmask"](self.matcher, self.bitmask)
        return STATE["apply_bitmask"](logits, self.bitmask)


def get_grammar(schema: dict[str, Any]) -> Any:
    matcher_cls = STATE["LLMatcher"]
    key = hashlib.sha256(json.dumps(schema, sort_keys=True).encode()).hexdigest()
    if key not in GRAMMAR_CACHE:
        grammar = matcher_cls.grammar_from_json_schema(schema)
        error = matcher_cls.validate_grammar(grammar)
        if error:
            raise InvalidSchemaError(str(error))
        GRAMMAR_CACHE[key] = grammar
    return GRAMMAR_CACHE[key]


def run_completion(payload: dict[str, Any]) -> dict[str, Any]:
    LLMatcher, stream_generate, make_sampler = (
        STATE["LLMatcher"],
        STATE["stream_generate"],
        STATE["make_sampler"],
    )
    model, tokenizer, ll_tokenizer = STATE["model"], STATE["tokenizer"], STATE["ll_tokenizer"]
    messages = payload.get("messages") or []
    temperature = float(payload.get("temperature", 0.2))
    max_tokens = int(payload.get("max_tokens", 900))
    seed = payload.get("seed")
    response_format = payload.get("response_format") or {}
    schema = (response_format.get("json_schema") or {}).get("schema")
    if not isinstance(schema, dict):
        raise SchemaRequiredError()

    grammar = get_grammar(schema)
    prompt = tokenizer.apply_chat_template(messages, add_generation_prompt=True, tokenize=False)
    prompt_len = len(tokenizer.encode(prompt))
    if prompt_len > MAX_PROMPT_TOKENS:
        raise ContextTooLargeError(
            f"prompt too long: {prompt_len} tokens (limit {MAX_PROMPT_TOKENS})"
        )

    matcher = LLMatcher(ll_tokenizer, grammar, log_level=0)
    processor = SchemaProcessor(matcher, ll_tokenizer.vocab_size, prompt_len)
    sampler = make_sampler(temp=temperature)

    with GENERATION_LOCK:
        # MLX draws from one global random state, so the seed is set where no other generation
        # can draw in between. Only an evaluation run names one (T-289).
        if seed is not None:
            STATE["seed_random"](int(seed))
        text = ""
        completion_tokens = 0
        reported_finish: str | None = None
        for response in stream_generate(
            model,
            tokenizer,
            prompt,
            max_tokens=max_tokens,
            sampler=sampler,
            logits_processors=[processor],
        ):
            text += response.text
            completion_tokens += 1
            reported_finish = getattr(response, "finish_reason", None) or reported_finish
            if matcher.is_stopped():
                break

    # A finished schema or the model's own EOS is "stop"; running into max_tokens is
    # "length", which is what makes the caller retry with more headroom. mlx-lm reports
    # the reason on its last response; without it, the token count decides.
    if matcher.is_stopped():
        finish_reason = "stop"
    elif reported_finish in {"stop", "length"}:
        finish_reason = reported_finish
    else:
        finish_reason = "length" if completion_tokens >= max_tokens else "stop"

    model = payload.get("model")
    return {
        "id": f"chatcmpl-{uuid.uuid4().hex}",
        "created": int(time.time()),
        "choices": [
            {
                "index": 0,
                "finish_reason": finish_reason,
                "message": {"role": "assistant", "content": text},
            }
        ],
        "usage": {
            "prompt_tokens": prompt_len,
            "completion_tokens": completion_tokens,
            "total_tokens": prompt_len + completion_tokens,
        },
        "model": model if isinstance(model, str) and model else DEFAULT_MODEL,
        "object": "chat.completion",
    }


# A refused request's body is dropped, up to this size and for this long (see _discard_body).
REFUSED_BODY_DISCARD_LIMIT = 64 * 1024
REFUSED_BODY_DISCARD_TIMEOUT_SECONDS = 2.0


class Handler(BaseHTTPRequestHandler):
    def log_message(self, format: str, *args: Any) -> None:
        print(f"MLX bridge: {self.address_string()} - {format % args}", flush=True)

    def _send_json(self, status: int, body: dict[str, Any]) -> None:
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _send_error(
        self,
        status: int,
        code: str,
        error_type: str,
        message: str,
        param: str | None = None,
        **extra: Any,
    ) -> None:
        """The one error envelope (contract 3.1): {"error": {message, type, param, code}}.

        Extra fields travel inside the error object and carry the `x_` prefix the contract
        requires of anything it does not define itself (`x_status` on a 503).
        """
        error = {"message": message, "type": error_type, "param": param, "code": code, **extra}
        self._send_json(status, {"error": error})

    def _send_unavailable(self) -> None:
        # The load failure itself stays in the log; the client only learns "not coming back".
        failed = STATE["error"] is not None
        self._send_error(
            503,
            "unavailable",
            "service_unavailable_error",
            "model failed to load" if failed else "model is still loading",
            x_status="unavailable" if failed else "loading",
        )

    def _read_payload(self) -> dict[str, Any]:
        """The request body as a JSON object, or the refusal that explains why it is not one."""
        raw_length = (self.headers.get("Content-Length") or "0").strip()
        if not (raw_length.isascii() and raw_length.isdigit()):
            self.close_connection = True
            raise InvalidRequestError("Content-Length must be a non-negative integer")
        length = int(raw_length)
        if length > MAX_REQUEST_BYTES:
            self.close_connection = True
            raise RequestTooLargeError(f"request body is larger than {MAX_REQUEST_BYTES} bytes")
        try:
            payload = json.loads(self.rfile.read(length))
        except ValueError as exc:  # JSONDecodeError and UnicodeDecodeError both
            raise InvalidRequestError("request body is not valid JSON") from exc
        if not isinstance(payload, dict):
            raise InvalidRequestError("request body must be a JSON object")
        return payload

    @staticmethod
    def _check_chat_request(payload: dict[str, Any]) -> None:
        model = payload.get("model")
        if not isinstance(model, str) or not model:
            raise InvalidRequestError("model is required", param="model")
        messages = payload.get("messages")
        if not isinstance(messages, list) or not messages:
            raise InvalidRequestError("messages must be a non-empty array", param="messages")
        for index, message in enumerate(messages):
            role = message.get("role") if isinstance(message, dict) else None
            if role not in CHAT_ROLES:
                raise InvalidRequestError(
                    "role must be system, user or assistant", param=f"messages[{index}].role"
                )

    def _discard_body(self) -> None:
        """Read and drop a small body that no code has read, before a refusal is sent.

        Closing a socket with unread bytes resets the connection on Windows, and the client
        loses the answer that was already on its way -- an intermittent failure that shows up
        under load. Anything unbounded, invalid or slow is left unread, so a refused client
        cannot make the bridge wait: a body that is too large or has no length is not waited
        for, and one deadline covers the whole body, not each chunk.
        """
        if self.headers.get("Transfer-Encoding"):
            return
        try:
            length = int((self.headers.get("Content-Length") or "").strip())
        except ValueError:
            return
        if length <= 0 or length > REFUSED_BODY_DISCARD_LIMIT:
            return
        deadline = time.monotonic() + REFUSED_BODY_DISCARD_TIMEOUT_SECONDS
        remaining = length
        try:
            while remaining > 0:
                rest = deadline - time.monotonic()
                if rest <= 0:
                    return
                self.connection.settimeout(rest)
                chunk = self.rfile.read1(remaining)
                if not chunk:
                    return
                remaining -= len(chunk)
        except OSError:
            pass

    def do_GET(self) -> None:
        # /x/v1/health is the contract's path (2.4); /health is what Quiltor's own callers use.
        if self.path in {"/x/v1/health", "/health"}:
            if STATE["ready"]:
                self._send_json(200, {"status": "ok", "contract": "lac-v1"})
            else:
                self._send_unavailable()
            return
        self._send_error(404, "not_found", "invalid_request_error", "not found")

    def _authorized(self) -> bool:
        """Whether the request carries the key Quiltor started this bridge with (T-58 P4).

        The key arrives in QUILTOR_SIDECAR_KEY, never in argv. A bridge started by hand without
        one stays open, as llama-server does without --api-key. The comparison is constant-time.
        """
        expected = os.environ.get("QUILTOR_SIDECAR_KEY", "")
        if not expected:
            return True
        supplied = self.headers.get("Authorization", "")
        return hmac.compare_digest(supplied.encode(), f"Bearer {expected}".encode())

    def do_POST(self) -> None:
        if self.path not in {"/v1/chat/completions", "/tokenize"}:
            self._discard_body()
            self._send_error(404, "not_found", "invalid_request_error", "not found")
            return
        if not self._authorized():
            self._discard_body()
            self._send_error(401, "invalid_api_key", "invalid_request_error", "invalid api key")
            return
        if not STATE["ready"]:
            self._discard_body()
            self._send_unavailable()
            return
        try:
            payload = self._read_payload()
            if self.path == "/v1/chat/completions":
                self._check_chat_request(payload)
            if self.path == "/tokenize":
                tokens = STATE["tokenizer"].encode(str(payload.get("content", "")))
                self._send_json(200, {"tokens": list(tokens)})
                return
            result = run_completion(payload)
            self._send_json(200, result)
        except BridgeRequestError as exc:
            self._send_error(exc.status, exc.code, exc.error_type, exc.message, exc.param)
        except (ValueError, TypeError) as exc:
            # A field with a value the bridge cannot use (a temperature that is not a number).
            print(f"MLX bridge: invalid request value: {exc}", flush=True)
            self._send_error(
                400,
                "invalid_request",
                "invalid_request_error",
                "a request field has an invalid value",
            )
        except Exception as exc:  # noqa: BLE001 -- surface every failure as a 500, never let the handler crash the server
            # The text is fixed: what went wrong is in the log, not in a reply to whoever asked.
            print(f"MLX bridge: request failed: {exc}", flush=True)
            self._send_error(500, "internal_error", "api_error", "internal server error")


def main() -> None:
    global MAX_PROMPT_TOKENS
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model", required=True, help="path to an MLX model directory")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--max-prompt-tokens", type=int, default=MAX_PROMPT_TOKENS)
    args = parser.parse_args()

    MAX_PROMPT_TOKENS = args.max_prompt_tokens

    server = ThreadingHTTPServer((args.host, args.port), Handler)
    threading.Thread(target=load_model, args=(args.model,), daemon=True).start()
    print(
        f"MLX bridge: listening on http://{args.host}:{args.port} (model loading in background)",
        flush=True,
    )
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.shutdown()


if __name__ == "__main__":
    for stream in (sys.stdout, sys.stderr):
        if stream and stream.encoding and stream.encoding.lower() != "utf-8":
            # The interpreter's standard streams are TextIOWrapper; typeshed says TextIO.
            cast(io.TextIOWrapper, stream).reconfigure(encoding="utf-8")
    main()
