from __future__ import annotations

import hashlib
import http.client
import io
import json
import logging
import os
import queue
import re
import shutil
import socket
import subprocess
import threading
import time
import urllib.parse
import urllib.request
import zipfile
from collections import deque
from collections.abc import Callable, Collection, Iterator, Mapping
from pathlib import Path
from typing import cast

from quiltor.application.errors import RequestInvalid
from quiltor.domain.text_offsets import utf16_length
from quiltor.infrastructure.platform import process_supervisor, system
from quiltor.modules.writing_assistance.errors import (
    ChecksumMismatch,
    DownloadFailed,
    GrammarStartFailed,
    GrammarUnavailable,
    JavaMissing,
)
from quiltor.modules.writing_assistance.grammar.contract import (
    JAVA_MINIMUM,
    LANGUAGETOOL_SHA256,
    LANGUAGETOOL_URL,
    LANGUAGETOOL_VERSION,
)
from quiltor.modules.writing_assistance.grammar.groups import (
    GRAMMAR_GROUPS,
    categories_of,
    grammar_group,
)
from quiltor.modules.writing_assistance.grammar.style import (
    STYLE_LEVEL,
    style_category,
    style_requests,
    style_rules,
    style_values,
)

_log = logging.getLogger(__name__)

# Characters per request to LanguageTool. A 200k chapter took 18 s on a fast
# machine as a single request, close to the timeout, and a shared host is
# slower; 20k sections stay at a few seconds each.
GRAMMAR_SECTION_LIMIT = 20_000
# Seconds to wait for one section's reply.
GRAMMAR_SECTION_TIMEOUT = 20
# Seconds for a whole style run, which asks about each section more than once. A proxy in front of
# a server gives up after 60 s by default; what is found by then has to be on its way.
STYLE_RUN_LIMIT = 50
# Two, unlike the grammar check (`_issues`): the author waits for this run, and it is asked for
# once and not after every pause in typing. So a style run, which counts as one check against the
# limit of an account, puts two requests at once on LanguageTool (F-199s2-3).
STYLE_REQUESTS_AT_ONCE = 2

_SENTENCE_END = re.compile(r"[.!?…][\"'»«“”)]*\s")


def _utf16_slice(text: str, start: int, length: int) -> str:
    raw = text.encode("utf-16-le")[2 * start : 2 * (start + length)]
    return raw.decode("utf-16-le", errors="replace")


def _sections(text: str, limit: int) -> list[str]:
    """Split text into consecutive pieces of at most `limit` characters that
    join back to the text. Cuts after a blank line, else after a line break,
    else after a sentence end, else at the limit itself."""
    sections = []
    rest = text
    while len(rest) > limit:
        window = rest[:limit]
        cut = window.rfind("\n\n")
        cut = cut + 2 if cut > 0 else 0
        if not cut:
            cut = window.rfind("\n") + 1
        if not cut:
            ends = list(_SENTENCE_END.finditer(window))
            cut = ends[-1].end() if ends else limit
        sections.append(rest[:cut])
        rest = rest[cut:]
    sections.append(rest)
    return sections


def _paragraphs_checked(sections: list[str], checked: list[bool]) -> dict[str, int]:
    """Of the paragraphs with text, how many lie in checked sections from beginning to end."""
    total = whole = 0
    begun, complete = False, True
    for section, is_checked in zip(sections, checked, strict=True):
        for number, piece in enumerate(section.split("\n\n")):
            if number:
                total += begun
                whole += begun and complete
                begun, complete = False, True
            if piece.strip():
                begun = True
                complete = complete and is_checked
    return {"checked": whole + (begun and complete), "total": total + begun}


def _java_version(java: str | None) -> int | None:
    if not java:
        return None
    try:
        result = subprocess.run(
            [java, "-version"],
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
            creationflags=system.spawn_flags(),
        )
        match = re.search(r'version "(?:1\.)?(\d+)', result.stderr + result.stdout)
        return int(match.group(1)) if match else None
    except (OSError, subprocess.SubprocessError):
        return None


def _safe_extract(archive: zipfile.ZipFile, target: Path) -> None:
    root = target.resolve()
    for member in archive.infolist():
        destination = (target / member.filename).resolve()
        if root not in destination.parents and destination != root:
            raise ValueError("unsafe LanguageTool archive")
    archive.extractall(target)


def external_grammar_enabled() -> bool:
    """An external LanguageTool server is configured and explicitly enabled."""
    return bool(
        os.environ.get("QUILTOR_LANGUAGETOOL_URL", "").strip()
        and os.environ.get("QUILTOR_LANGUAGETOOL_EXTERNAL_OPT_IN") == "1"
    )


class LanguageToolManager:
    def __init__(self, data_dir: Path, *, local: bool = True):
        # local=False is the external server only, for builds that may neither
        # download LanguageTool nor start Java: no `java -version`, no install,
        # no spawn. See infrastructure/writing_assistance/factory.py.
        self.local = local
        self.root = data_dir / "writing-assistance" / f"LanguageTool-{LANGUAGETOOL_VERSION}"
        self.java = shutil.which("java") if local else None
        self.process: subprocess.Popen | None = None
        self.port: int | None = None
        self.lock = threading.RLock()
        # The last server asked for its rules, and what it answered.
        self._server_rules: tuple[str, frozenset[str]] | None = None

    @property
    def server_jar(self) -> Path:
        return self.root / "languagetool-server.jar"

    def status(self) -> dict:
        java_version = _java_version(self.java) if self.local else None
        configured_url = os.environ.get("QUILTOR_LANGUAGETOOL_URL", "").strip()
        external_opt_in = os.environ.get("QUILTOR_LANGUAGETOOL_EXTERNAL_OPT_IN") == "1"
        running = self.process is not None and self.process.poll() is None
        external_enabled = bool(configured_url and external_opt_in)
        local_available = (
            self.local
            and self.server_jar.exists()
            and java_version is not None
            and java_version >= JAVA_MINIMUM
        )
        return {
            # `supported` is the edition's verdict, `available` this machine's:
            # supported-but-unavailable means "install Java and click the
            # button", unsupported means the button should not exist. See
            # src/quiltor/modules/writing_assistance/grammar/unavailable.py.
            "supported": True,
            "unsupportedReason": "",
            # A configured and enabled external server replaces the local one
            # entirely (check() never falls back), so Java and the JAR stop
            # mattering for availability.
            "available": external_enabled or local_available,
            "installed": self.local and self.server_jar.exists(),
            "running": running,
            "version": LANGUAGETOOL_VERSION,
            "javaVersion": java_version,
            "javaRequired": JAVA_MINIMUM,
            "externalConfigured": bool(configured_url),
            "externalEnabled": external_enabled,
            "download": {
                "url": LANGUAGETOOL_URL,
                "checksum": f"sha256:{LANGUAGETOOL_SHA256}",
                "license": "LGPL-2.1-or-later",
            },
        }

    def install(self) -> dict:
        if not self.local:
            raise PermissionError("This Quiltor build cannot install LanguageTool locally")
        java_version = _java_version(self.java)
        if java_version is None or java_version < JAVA_MINIMUM:
            raise JavaMissing(params={"required": JAVA_MINIMUM})
        request = urllib.request.Request(
            LANGUAGETOOL_URL, headers={"User-Agent": "Quiltor local installer"}
        )
        try:
            with urllib.request.urlopen(request, timeout=120) as response:
                payload = response.read()
        except (OSError, http.client.HTTPException) as exc:
            # URLError, HTTPError and socket timeouts are all OSError; a
            # connection closed mid-body is IncompleteRead, an HTTPException.
            raise DownloadFailed() from exc
        if hashlib.sha256(payload).hexdigest() != LANGUAGETOOL_SHA256:
            raise ChecksumMismatch()
        parent = self.root.parent
        parent.mkdir(parents=True, exist_ok=True)
        temporary = parent / f".{self.root.name}.installing"
        if temporary.exists():
            shutil.rmtree(temporary)
        temporary.mkdir()
        try:
            with zipfile.ZipFile(io.BytesIO(payload)) as archive:
                _safe_extract(archive, temporary)
            extracted = temporary / self.root.name
            if not (extracted / "languagetool-server.jar").exists():
                raise ValueError("LanguageTool server is missing")
            if self.root.exists():
                shutil.rmtree(self.root)
            os.replace(extracted, self.root)
        finally:
            if temporary.exists():
                shutil.rmtree(temporary)
        return {"ok": True, **self.status()}

    def _local_url(self) -> str:
        if not self.local:
            raise PermissionError("This Quiltor build cannot start LanguageTool locally")
        with self.lock:
            if self.process is not None and self.process.poll() is None and self.port:
                return f"http://127.0.0.1:{self.port}/v2/check"
            status = self.status()
            if not status["installed"]:
                raise FileNotFoundError("LanguageTool is not installed")
            if not status["available"]:
                raise JavaMissing(params={"required": JAVA_MINIMUM})
            with socket.socket() as candidate:
                candidate.bind(("127.0.0.1", 0))
                self.port = candidate.getsockname()[1]
            self.process = process_supervisor().spawn(
                [
                    # `available` above implies a Java executable was found.
                    cast(str, self.java),
                    "-cp",
                    str(self.server_jar),
                    "org.languagetool.server.HTTPServer",
                    "--port",
                    str(self.port),
                ],
                cwd=self.root,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            url = f"http://127.0.0.1:{self.port}/v2/check"
            for _ in range(40):
                if self.process.poll() is not None:
                    break
                try:
                    with urllib.request.urlopen(
                        f"http://127.0.0.1:{self.port}/v2/languages", timeout=0.25
                    ):
                        return url
                except OSError:
                    time.sleep(0.1)
            self.close()
            raise GrammarStartFailed()

    def check(
        self, language: str, text: str, custom_words: list[str], groups_off: Collection[object] = ()
    ) -> dict:
        url = self._check_url(language, text)
        own = {word.casefold() for word in custom_words if isinstance(word, str)}
        if all(group in groups_off for group in GRAMMAR_GROUPS):
            return {"ok": True, "language": language, "issues": []}
        # Told to LanguageTool, because a finding of one group can hide one of another, and looked
        # at again in the answer: a category this version cannot name goes with the grammar group.
        off = categories_of(groups_off)
        parameters = {"disabledCategories": ",".join(off)} if off else {}
        issues = []
        for issue, found, rule in self._issues(url, language, text, parameters):
            category = rule.get("category") or {}
            if found.casefold() in own or grammar_group(str(category.get("id", ""))) in groups_off:
                continue
            issues.append({**issue, "category": str(category.get("name", ""))})
        return {"ok": True, "language": language, "issues": issues}

    def check_style(
        self,
        language: str,
        text: str,
        groups_off: Collection[object],
        thresholds: Mapping[str, object],
        stopped: Callable[[], bool] = lambda: False,
    ) -> dict:
        until = time.monotonic() + STYLE_RUN_LIMIT
        url = self._check_url(language, text)
        requests = []
        # Without a rule to look for, LanguageTool refuses the request; nothing is to be found.
        for together in style_requests(self._known(url, language, style_rules(groups_off))):
            parameters = {
                "enabledRules": ",".join(together),
                "enabledOnly": "true",
                "level": STYLE_LEVEL,
            }
            values = style_values(together, thresholds)
            if values:
                parameters["ruleValues"] = ",".join(values)
            requests.append(parameters)
        sections = _sections(text, GRAMMAR_SECTION_LIMIT)
        # Section by section: a run that ends early has the beginning of the text behind it.
        waiting: deque[tuple[int, int, Mapping[str, str]]] = deque()
        base = 0
        for index, section in enumerate(sections):
            waiting += [(index, base, parameters) for parameters in requests]
            base += utf16_length(section)
        # What a request found or why it failed, by section; None from each thread that is through.
        answers: queue.SimpleQueue[tuple[int, list[dict] | Exception] | None] = queue.SimpleQueue()
        # Set when the run is over, however it ends: the two threads send nothing more (F-199s2-1).
        over = threading.Event()

        def ask() -> None:
            while waiting and not over.is_set() and not stopped() and time.monotonic() < until:
                try:
                    index, base, parameters = waiting.popleft()
                except IndexError:
                    break
                seconds = min(GRAMMAR_SECTION_TIMEOUT, max(0.1, until - time.monotonic()))
                try:
                    found = self._section_issues(
                        url, language, sections[index], base, parameters, seconds
                    )
                    answers.put(
                        (
                            index,
                            [
                                # Its own ids: both runs can find the same place.
                                {
                                    **issue,
                                    "id": f"style-{issue['id']}",
                                    "category": style_category(issue["ruleId"]),
                                }
                                for issue, _, _ in found
                            ],
                        )
                    )
                except Exception as exc:  # noqa: BLE001 - the run itself raises it or goes on
                    answers.put((index, exc))
            answers.put(None)

        # Not a pool: that would hold the end of the app until every request is through.
        for _ in range(STYLE_REQUESTS_AT_ONCE):
            threading.Thread(target=ask, name="quiltor-style-check", daemon=True).start()
        # How many requests of each section have no answer yet.
        left = [len(requests)] * len(sections)
        issues: list[dict] = []
        answered = False
        failed = 0
        asking = STYLE_REQUESTS_AT_ONCE
        try:
            while asking:
                try:
                    answer = answers.get(timeout=max(0, until - time.monotonic()))
                except queue.Empty:
                    break
                if answer is None:
                    asking -= 1
                    continue
                index, found = answer
                # What the other requests find is still worth its place.
                if isinstance(found, GrammarUnavailable):
                    failed += 1
                    continue
                if isinstance(found, Exception):
                    raise found
                issues += found
                answered = True
                left[index] -= 1
        finally:
            over.set()
        if failed:
            # Only the number: the exception text may echo the request (F-199s2-2).
            _log.warning("%d of the style run's requests to LanguageTool got no answer", failed)
        if requests and not answered and not stopped():
            raise GrammarUnavailable()
        issues.sort(key=lambda issue: (issue["from"], issue["to"], issue["ruleId"]))
        paragraphs = _paragraphs_checked(sections, [not missing for missing in left])
        return {"ok": True, "language": language, "issues": issues, "paragraphs": paragraphs}

    def _check_url(self, language: str, text: str) -> str:
        """Where to send the check of this text, or the reason why it is not sent."""
        if language != "de-DE" or not text or len(text) > 200_000:
            # The author's request, not the grammar server: 400, not "unavailable" (F-538-8).
            raise RequestInvalid("invalid grammar check")
        external_url = os.environ.get("QUILTOR_LANGUAGETOOL_URL", "").strip()
        if not external_url:
            return self._local_url()
        if os.environ.get("QUILTOR_LANGUAGETOOL_EXTERNAL_OPT_IN") != "1":
            raise PermissionError("External grammar checking is not enabled")
        return external_url.rstrip("/") + "/v2/check"

    def _known(self, url: str, language: str, rules: list[str]) -> list[str]:
        """The rules this server knows. LanguageTool passes over an unknown name in silence, so
        it is asked once for its rules, and the log names what is missing. A server that does
        not answer that question is asked for all of them."""
        asked = self._server_rules
        if asked is None or asked[0] != url:
            query = urllib.parse.urlencode({"language": language})
            request = urllib.request.Request(
                f"{url.removesuffix('/check')}/configinfo?{query}",
                headers={"User-Agent": "Quiltor local grammar"},
            )
            try:
                with urllib.request.urlopen(request, timeout=GRAMMAR_SECTION_TIMEOUT) as response:
                    listed = json.load(response)["rules"]
                known = frozenset(str(rule["ruleId"]) for rule in listed)
            except (OSError, ValueError, KeyError, TypeError):
                return rules
            if not known:
                return rules
            asked = self._server_rules = (url, known)
            missing = [rule for rule in style_rules([]) if rule not in known]
            if missing:
                _log.warning("LanguageTool does not know these style rules: %s", ", ".join(missing))
        return [rule for rule in rules if rule in asked[1]]

    def _issues(
        self, url: str, language: str, text: str, parameters: Mapping[str, str]
    ) -> Iterator[tuple[dict, str, dict]]:
        """The findings of all sections of the text, see `_section_issues`."""
        # One request per section, one after the other: each gets its own
        # timeout, so a long chapter on a slow host no longer runs into it as
        # a whole. Not in parallel, because LanguageTool is CPU-bound and the
        # shared host gains nothing from two checks fighting for the cores,
        # while memory use would double. Any failed section fails the whole
        # check; a partial list would look like a clean result.
        base = 0  # UTF-16 offset of the section in the whole text
        for section in _sections(text, GRAMMAR_SECTION_LIMIT):
            yield from self._section_issues(
                url, language, section, base, parameters, GRAMMAR_SECTION_TIMEOUT
            )
            base += utf16_length(section)

    def _section_issues(
        self,
        url: str,
        language: str,
        section: str,
        base: int,
        parameters: Mapping[str, str],
        seconds: float,
    ) -> Iterator[tuple[dict, str, dict]]:
        """Each finding as the client gets it but for its category, the text it stands for, and
        the rule as LanguageTool gives it."""
        matches = self._check_section(url, language, section, parameters, seconds)
        for index, match in enumerate(matches):
            if not isinstance(match, dict):
                raise GrammarUnavailable()
            start, length = int(match.get("offset", -1)), int(match.get("length", 0))
            # LanguageTool counts UTF-16 code units (Java chars), and so
            # does the client (JavaScript strings); Python str does not.
            if start < 0 or length <= 0 or start + length > utf16_length(section):
                continue
            found = _utf16_slice(section, start, length)
            start += base
            rule = match.get("rule") or {}
            seed = f"{start}:{length}:{rule.get('id', '')}:{index}".encode()
            issue = {
                "id": hashlib.sha1(seed, usedforsecurity=False).hexdigest()[:16],
                "from": start,
                "to": start + length,
                "ruleId": str(rule.get("id", "")),
                "message": str(match.get("message", ""))[:1000],
                "replacements": [
                    str(item.get("value", ""))
                    for item in match.get("replacements", [])[:8]
                    if item.get("value")
                ],
            }
            yield issue, found, rule

    def _check_section(
        self, url: str, language: str, text: str, parameters: Mapping[str, str], seconds: float
    ) -> list:
        body = urllib.parse.urlencode({"language": language, "text": text, **parameters}).encode()
        request = urllib.request.Request(
            url,
            data=body,
            headers={
                "Content-Type": "application/x-www-form-urlencoded",
                "User-Agent": "Quiltor local grammar",
            },
        )
        try:
            with urllib.request.urlopen(request, timeout=seconds) as response:
                result = json.load(response)
        except (OSError, ValueError, http.client.HTTPException) as exc:
            # OSError covers unreachable, HTTPError (4xx/5xx) and timeouts;
            # ValueError a reply that is not JSON, HTTPException one cut short
            # (IncompleteRead) or with a broken status line. The exception text may echo
            # the request, so only the code leaves this method.
            raise GrammarUnavailable() from exc
        if not isinstance(result, dict):
            raise GrammarUnavailable()
        matches = result.get("matches", [])
        return matches if isinstance(matches, list) else []

    def close(self) -> None:
        with self.lock:
            if self.process is not None and self.process.poll() is None:
                self.process.terminate()
                try:
                    self.process.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    self.process.kill()
            self.process = None
            self.port = None
