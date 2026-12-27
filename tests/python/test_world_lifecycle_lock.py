"""The world lifecycle lock (T-501): its order against the application lock, and its width.

A world is looked up under its own lock of `world_lifecycle`, and every route that removes,
replaces or sets aside a world's files takes that lock (T-502: one per world). It is always
taken before `application.lock`, never while that is held; a lookup inside `with app.lock`
would turn the order round.
"""

from __future__ import annotations

import ast
import contextlib
import errno
import http.client
import inspect
import json
import os
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

import _isolation  # noqa: F401

from quiltor.application.worlds.lifecycle_locks import WorldLifecycleLocks
from quiltor.delivery.http import routes as api_routes
from quiltor.delivery.http.routes import worlds as worlds_routes
from quiltor.hosts.web import server as web_server
from quiltor.infrastructure.persistence import assistant_interactions
from quiltor.infrastructure.persistence.adapters import worlds as worlds_adapter
from quiltor.infrastructure.persistence.assistant_interactions import (
    ApplicationAssistantWorldAccess,
    LockedAssistantInteractionLogger,
)
from quiltor.infrastructure.persistence.sqlite import config, world_catalog
from tests.python.request_timeout import REQUEST_TIMEOUT
from tests.python.serving import serve
from tests.python.test_example_world_preview import _Server

ROUTES = Path(api_routes.__file__).parent
LOOKUPS = {
    "world_from_body",
    "resolve_world",
    "_resolve_world_or_respond",
    "_endpoint_for",
    "holding",
    "_lifecycle",
}

# Every route that removes or moves away a world's files (report D-T-501, fix2). Restores, sync and
# history write into the live database in place; it never goes missing under a lookup.
LIFECYCLE = {
    "/api/worlds/open-example",
    "/api/worlds/discard-preview",
    "/api/worlds/delete",
    "/api/worlds/purge",
    # T-439-2: setting a damaged world aside moves the live file away (os.replace).
    "/api/backups/damaged/restore",
    "/api/worlds/purge-damaged",
}


SOURCES = (
    *sorted(ROUTES.glob("*.py")),
    Path(web_server.__file__),
    Path(assistant_interactions.__file__),
)


def _name(node: ast.AST) -> str | None:
    if isinstance(node, ast.Attribute):
        return node.attr
    return node.id if isinstance(node, ast.Name) else None


def _takes_application_lock(expression: ast.expr) -> bool:
    # `history_lock(world)` takes the world's history and then the application lock (T-233).
    if isinstance(expression, ast.Call):
        return _name(expression.func) == "history_lock"
    return _name(expression) in {"lock", "_lock"}


def _takes_world_lock(expression: ast.expr) -> bool:
    return isinstance(expression, ast.Call) and _name(expression.func) == "holding"


def _under(tree: ast.AST, takes) -> list[ast.AST]:
    """Every node that runs while a lock `takes` recognises is held: the later items of the
    same `with`, and its body."""

    found: list[ast.AST] = []
    for block in ast.walk(tree):
        if not isinstance(block, ast.With):
            continue
        for index, item in enumerate(block.items):
            if takes(item.context_expr):
                for part in (*block.items[index + 1 :], *block.body):
                    found.extend(ast.walk(part))
                break
    return found


# Helpers that call an argument while they hold the application's lock, by the argument's position.
CALLED_UNDER_THE_APPLICATION_LOCK = {"_read_then_render": 3}


def _handed_under_the_lock(tree: ast.AST) -> list[ast.AST]:
    return [
        node
        for call in ast.walk(tree)
        if isinstance(call, ast.Call) and _name(call.func) in CALLED_UNDER_THE_APPLICATION_LOCK
        for node in ast.walk(call.args[CALLED_UNDER_THE_APPLICATION_LOCK[_name(call.func) or ""]])
    ]


def _takes_plain_application_lock(expression: ast.expr) -> bool:
    return _name(expression) in {"lock", "_lock"}


def _reversed_orders(tree: ast.AST) -> list[str]:
    under = (*_under(tree, _takes_application_lock), *_handed_under_the_lock(tree))
    # The history comes before the application lock: a holder of `lock` never waits for it.
    taken_late = (
        *_under(tree, _takes_plain_application_lock),
        *_handed_under_the_lock(tree),
    )
    return [
        *(
            f"{getattr(node, 'lineno', '?')} {_name(node)}"
            for node in under
            if _name(node) in LOOKUPS
        ),
        *(
            f"{node.lineno} {_name(node.func)}"
            for node in taken_late
            if isinstance(node, ast.Call)
            and _name(node.func) in {"history_lock", "writing_history"}
        ),
    ]


# What asks the backup server or the login service (T-525). Under neither lock, in the backup
# routes: a slow server would stop every save. The runtime check of the same is
# test_backup_damaged_network.py.
NETWORK = {
    "sources",  # asks the server once it has let go of the lock `locked=` gives it
    "remote_section",
    "gather",
    "prepare_remote",
    "backup_authorization",
    "snapshots",
    "fetch_blob",
    "restore_remote",
}
# Named exceptions, rebuilt the same way in T-526: keeping a version with `push` (C) and
# /api/backup/restore (D) still talk to the server under app.lock.
NETWORK_UNDER_LOCK_UNTIL_T526 = {"snapshot", "restore_from_endpoint"}


def _functions(tree: ast.AST) -> dict[str, ast.FunctionDef]:
    return {node.name: node for node in ast.walk(tree) if isinstance(node, ast.FunctionDef)}


def _lock_helpers(functions: dict[str, ast.FunctionDef]) -> set[str]:
    """The module's own context managers that take a lock, such as `_world_locks`: `with` one
    of them holds what it takes. A route that takes a lock is none: it does not yield."""
    return {
        name
        for name, function in functions.items()
        if any(isinstance(node, ast.Yield) for node in ast.walk(function))
        and any(
            isinstance(node, ast.With)
            and any(
                _takes_application_lock(item.context_expr) or _takes_world_lock(item.context_expr)
                for item in node.items
            )
            for node in ast.walk(function)
        )
    }


def _asks_the_server(functions: dict[str, ast.FunctionDef]) -> set[str]:
    """NETWORK and every function of the module that calls one of them, at any depth."""
    asking = set(NETWORK)
    while True:
        more = {
            name
            for name, function in functions.items()
            if name not in asking
            and any(
                isinstance(node, ast.Call) and _name(node.func) in asking
                for node in ast.walk(function)
            )
        }
        if not more:
            return asking
        asking |= more


def _is_server_restore(node: ast.Call) -> bool:
    """`restore(...)` that may go to the server: it is given an authorization or the source
    "server". A restore from this machine is given neither."""
    if _name(node.func) != "restore":
        return False
    return any(keyword.arg == "authorization" for keyword in node.keywords) or any(
        isinstance(argument, ast.Constant) and argument.value == "server" for argument in node.args
    )


def _network_under_a_lock(tree: ast.AST) -> list[str]:
    functions = _functions(tree)
    helpers = _lock_helpers(functions)
    asking = _asks_the_server(functions) - helpers

    def takes(expression: ast.expr) -> bool:
        return (
            _takes_application_lock(expression)
            or _takes_world_lock(expression)
            or (isinstance(expression, ast.Call) and _name(expression.func) in helpers)
        )

    found: list[str] = []
    for function in functions.values():
        if function.name in NETWORK_UNDER_LOCK_UNTIL_T526 or function.name in helpers:
            continue
        found.extend(
            f"{function.name}:{node.lineno} {_name(node.func)}"
            for node in _under(function, takes)
            if isinstance(node, ast.Call)
            and (_name(node.func) in asking or _is_server_restore(node))
        )
    return sorted(set(found))


_HELPER = "def _locks(app, w):\n    with app.world_lifecycle.holding(w), app.lock:\n        yield\n"


class LockOrderTests(unittest.TestCase):
    def test_no_backup_route_asks_the_server_under_a_lock(self):
        source = ROUTES / "backup.py"
        self.assertEqual(_network_under_a_lock(ast.parse(source.read_text(encoding="utf-8"))), [])

    def test_the_network_guard_sees_a_call_under_either_lock(self):
        for code, found in (
            ("def f():\n    with app.lock:\n        app.gather(p)\n", True),
            ("def f():\n    with holding(w), app.lock:\n        remote_section(c)\n", True),
            ("def f():\n    with app.lock:\n        x = 1\n    gather(p)\n", False),
            ("def snapshot():\n    with app.lock:\n        gather(p)\n", False),
            # F-525-2: a helper that takes the locks, sources() under app.lock, a restore
            # that may go to the server, and a helper that asks the server.
            (_HELPER + "def f():\n    with _locks(app, w):\n        gather(p)\n", True),
            ("def f():\n    with app.lock:\n        d.sources(w, o, e, a)\n", True),
            (
                "def f():\n    with holding(w), app.lock:\n        d.restore(w, o, 'server', r)\n",
                True,
            ),
            (
                "def f():\n    with app.lock:\n        d.restore(w, o, s, r, authorization=a)\n",
                True,
            ),
            ("def f():\n    with app.lock:\n        d.restore(w, o, s, r, k)\n", False),
            ("def ask():\n    gather(p)\ndef f():\n    with app.lock:\n        ask()\n", True),
            (
                _HELPER + "def f():\n    with _locks(app, w):\n        d.restore(w, o, s, r)\n",
                False,
            ),
        ):
            with self.subTest(code=code):
                self.assertEqual(bool(_network_under_a_lock(ast.parse(code))), found)

    def test_no_world_lock_is_taken_while_the_application_lock_is_held(self):
        found = [
            f"{source.name}:{place}"
            for source in SOURCES
            for place in _reversed_orders(ast.parse(source.read_text(encoding="utf-8")))
        ]
        self.assertEqual(found, [], "the lifecycle lock comes before application.lock")

    def test_the_guard_sees_the_reversed_order_in_both_spellings(self):
        for source, reversed_order in (
            ("with app.lock, app.world_lifecycle.holding(w):\n    pass", True),
            ("with app.lock:\n    with app.world_lifecycle.holding(w):\n        pass", True),
            ("with app.world_lifecycle.holding(w), app.lock:\n    pass", False),
            ("with app.lock:\n    with app.history_lock(w):\n        pass", True),
            ("with app.lock, app.history_lock(w):\n    pass", True),
            ("with app.history_lock(w), app.lock:\n    pass", False),
            (
                "_read_then_render(h, r, app, lambda: app.world_lifecycle.holding(w), render)",
                True,
            ),
        ):
            with self.subTest(source=source):
                self.assertEqual(bool(_reversed_orders(ast.parse(source))), reversed_order)

    def test_no_code_takes_a_second_worlds_lock(self):
        for source in SOURCES:
            tree = ast.parse(source.read_text(encoding="utf-8"))
            nested = [
                node.lineno
                for node in _under(tree, _takes_world_lock)
                if isinstance(node, ast.expr) and _takes_world_lock(node)
            ]
            self.assertEqual(nested, [], source.name)

    def test_a_route_asks_for_a_worlds_endpoint_only_under_its_lock(self):
        # F-502-1: the question opens the world, and these routes hold no other lock.
        calls, guarded = [], []
        for source in SOURCES:
            tree = ast.parse(source.read_text(encoding="utf-8"))
            for found, nodes in (
                (calls, ast.walk(tree)),
                (guarded, _under(tree, _takes_world_lock)),
            ):
                found.extend(
                    f"{source.name}:{node.lineno}"
                    for node in nodes
                    if isinstance(node, ast.Call) and _name(node.func) == "endpoint_for_world"
                )
        self.assertTrue(calls)
        self.assertEqual(sorted(calls), sorted(guarded))

    def test_every_lifecycle_route_takes_a_worlds_lock_before_the_application_lock(self):
        for path in sorted(LIFECYCLE):
            handler = api_routes.SAVE[path].handler
            source = Path(inspect.getsourcefile(handler) or "")
            functions = {
                node.name: node
                for node in ast.parse(source.read_text(encoding="utf-8")).body
                if isinstance(node, ast.FunctionDef)
            }
            body = functions[handler.__name__]
            called = [
                functions[name]
                for node in ast.walk(body)
                if isinstance(node, ast.Call) and (name := _name(node.func)) in functions
            ]
            with self.subTest(route=path):
                self.assertTrue(
                    any(
                        isinstance(node, ast.expr) and _takes_application_lock(node)
                        for function in (body, *called)
                        for node in _under(function, _takes_world_lock)
                    )
                )

    def test_the_routes_that_remove_a_worlds_files_take_the_lifecycle_lock(self):
        marked = {
            path
            for table in (api_routes.GET, api_routes.SAVE)
            for path, registration in table.items()
            if registration.lifecycle
        }
        self.assertEqual(marked, LIFECYCLE)


class WorldLifecycleLocksTests(unittest.TestCase):
    def test_the_same_world_is_re_entrant_and_another_one_is_refused(self):
        locks = WorldLifecycleLocks()
        with locks.holding("a"):
            with locks.holding("a"):
                pass
            ran = []
            with self.assertRaises(RuntimeError), locks.holding("b"):
                ran.append("b")
            self.assertEqual(ran, [], "refused before anything under the second lock runs")
        with locks.holding("b"):  # nothing of the first world is left on this thread
            pass

    def test_one_world_excludes_itself_and_no_other(self):
        locks = WorldLifecycleLocks()
        entered = {"a": threading.Event(), "b": threading.Event()}

        def enter(world_id):
            with locks.holding(world_id):
                entered[world_id].set()

        with locks.holding("a"):
            threads = [threading.Thread(target=enter, args=(w,), daemon=True) for w in entered]
            for thread in threads:
                thread.start()
            self.assertTrue(entered["b"].wait(5))
            self.assertFalse(entered["a"].wait(0.2))
        self.assertTrue(entered["a"].wait(5))
        for thread in threads:
            thread.join(5)

    def test_an_id_nobody_uses_any_more_leaves_no_entry(self):
        locks = WorldLifecycleLocks()
        with contextlib.suppress(KeyError), locks.holding("unknown"):
            raise KeyError
        self.assertEqual(locks._entries, {})

    def test_a_waiting_thread_keeps_the_lock_it_waits_for(self):
        # Dropped with its holder, the entry would be made anew and let a third thread in
        # beside the one that had waited.
        locks = WorldLifecycleLocks()
        inside, most = 0, 0
        count = threading.Lock()

        def enter():
            nonlocal inside, most
            for _ in range(50):
                with locks.holding("a"):
                    with count:
                        inside += 1
                        most = max(most, inside)
                    time.sleep(0.0005)
                    with count:
                        inside -= 1

        threads = [threading.Thread(target=enter, daemon=True) for _ in range(6)]
        with locks.holding("a"):
            entry = locks._entries["a"]
            for thread in threads:
                thread.start()
            deadline = time.monotonic() + 5
            while entry.users < 7 and time.monotonic() < deadline:
                time.sleep(0.01)
            self.assertEqual(entry.users, 7, "the six waiting threads count as users")
        self.assertIs(locks._entries.get("a", entry), entry)
        for thread in threads:
            thread.join(20)
        self.assertEqual(most, 1)
        self.assertEqual(locks._entries, {})


class LockWidthTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        environment = patch.dict(
            os.environ, {"QUILTOR_HOST": "127.0.0.1", "QUILTOR_PUBLIC_URL": ""}
        )
        environment.start()
        self.addCleanup(environment.stop)
        self.server = _Server(Path(self.temp.name))
        self.addCleanup(self.temp.cleanup)
        self.addCleanup(self.server.close)

    def test_a_long_holder_of_the_application_lock_does_not_hold_up_polls_that_never_took_it(self):
        status, payload, _ = self.server.json(
            "POST", "/api/worlds/create", {"title": "Lange Sperre", "backupUrl": ""}
        )
        self.assertEqual(status, 200, payload)
        world_id = payload["world"]["id"]
        lock = self.server.application.lock
        for path in ("assistant/progress", "place-map"):
            with self.subTest(path=path):
                separator = "&" if "?" in path else "?"
                url = f"/api/{path}{separator}world={world_id}"
                answers: list[int] = []
                # A restore, simulated: it holds application.lock for as long as it runs.
                with lock:
                    reader = threading.Thread(
                        target=lambda url=url, answers=answers: answers.append(
                            self.server.json("GET", url)[0]
                        )
                    )
                    started = time.monotonic()
                    reader.start()
                    reader.join(min(5, REQUEST_TIMEOUT))
                    waited = time.monotonic() - started
                self.assertTrue(answers, f"{path} waited for application.lock ({waited:.1f} s)")

    def test_another_world_opens_while_a_removal_waits_for_the_application_lock(self):
        # F-501-4: the removal holds its world's lock and waits behind a long restore.
        ids = []
        for title in ("Wartet", "Frei"):
            payload = self.server.json(
                "POST", "/api/worlds/create", {"title": title, "backupUrl": ""}
            )[1]
            ids.append(payload["world"]["id"])
        waiting_id, free_id = ids
        url = f"/api/assistant/progress?world={free_id}"
        self.assertEqual(self.server.json("GET", url)[0], 200)
        application = self.server.application
        holding = WorldLifecycleLocks.holding
        held = threading.Event()

        @contextlib.contextmanager
        def observed(locks, world_id):
            with holding(locks, world_id):
                if world_id == waiting_id:
                    held.set()
                yield

        answers: list = []
        reads: list = []

        def read():
            started = time.monotonic()
            status = self.server.json("GET", url)[0]
            reads.append((status, time.monotonic() - started))

        with patch.object(WorldLifecycleLocks, "holding", observed):
            with application.lock:
                removal = threading.Thread(
                    target=lambda: answers.append(
                        self.server.json("POST", "/api/worlds/delete", {"id": waiting_id})[0]
                    ),
                    daemon=True,
                )
                removal.start()
                self.assertTrue(held.wait(REQUEST_TIMEOUT), "the removal never took its lock")
                time.sleep(2)
                reader = threading.Thread(target=read, daemon=True)
                reader.start()
                reader.join(2)
                in_time = list(reads)
                self.assertEqual(answers, [], "the removal did not wait")
            removal.join(REQUEST_TIMEOUT)
            reader.join(REQUEST_TIMEOUT)
        self.assertEqual(answers, [200])
        self.assertTrue(in_time, "the other world waited for the removal")
        self.assertEqual(in_time[0][0], 200)
        self.assertLess(in_time[0][1], 0.2)


class OpenExampleSweepTests(unittest.TestCase):
    """Opening the example world removes expired previews, each under its own lock (T-502)."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        environment = patch.dict(
            os.environ, {"QUILTOR_HOST": "127.0.0.1", "QUILTOR_PUBLIC_URL": ""}
        )
        environment.start()
        self.addCleanup(environment.stop)
        self.root = Path(self.temp.name)
        self.server = _Server(self.root)
        self.addCleanup(self.temp.cleanup)
        self.addCleanup(self.server.close)
        self.paths = config.SQLitePaths.from_data_directory(self.root)
        self.examples = self.server.application.application.example_worlds

    def _open(self) -> str:
        status, payload, _ = self.server.json("POST", "/api/worlds/open-example", {"lang": "de"})
        self.assertEqual(status, 200, payload)
        return payload["world"]["id"]

    def _file(self, world_id: str) -> Path:
        return self.paths.worlds / f"{world_id}.sqlite3"

    def _open_after(self, expired: list[str], meanwhile) -> str:
        """Open while `expired` were listed and `meanwhile` happened before their removal."""

        def listed():
            meanwhile()
            return expired

        with patch.object(self.examples, "expired_previews", listed):
            return self._open()

    def test_a_listed_preview_that_became_real_stays(self):
        old = self._open()
        new = self._open_after([old], lambda: world_catalog.finish_promotion(old, paths=self.paths))
        self.assertTrue(self._file(old).exists())
        self.assertTrue(self._file(new).exists())
        listed = self.server.json("GET", "/api/worlds")[1]["worlds"]
        self.assertEqual([world["id"] for world in listed], [old])

    def test_a_listed_preview_that_is_gone_is_no_error(self):
        old, other = self._open(), self._open()
        new = self._open_after(
            [old, other], lambda: world_catalog.discard_preview_world(old, paths=self.paths)
        )
        self.assertFalse(self._file(old).exists())
        self.assertFalse(self._file(other).exists(), "the sweep went on behind the missing one")
        self.assertTrue(self._file(new).exists())

    def test_a_preview_that_cannot_be_removed_stops_neither_the_sweep_nor_the_opening(self):
        held, other = self._open(), self._open()
        remove = world_catalog.discard_preview_world

        def busy(world_id, *args, **kwargs):
            if world_id == held:
                raise OSError(errno.EBUSY, "A file of this world is still in use.")
            return remove(world_id, *args, **kwargs)

        with patch.object(world_catalog, "discard_preview_world", busy):
            new = self._open_after([held, other], lambda: None)
        self.assertTrue(self._file(held).exists())
        self.assertFalse(self._file(other).exists())
        self.assertTrue(self._file(new).exists())

    def test_the_sweep_waits_for_a_lookup_of_the_same_preview(self):
        old = self._open()
        done: list[str] = []
        with self.server.application.world_lifecycle.holding(old):
            opening = threading.Thread(
                target=lambda: done.append(self._open_after([old], lambda: None)), daemon=True
            )
            opening.start()
            opening.join(0.5)
            self.assertEqual(done, [])
            self.assertTrue(self._file(old).exists())
        opening.join(REQUEST_TIMEOUT)
        self.assertEqual(len(done), 1)
        self.assertFalse(self._file(old).exists())

    def test_the_sweep_leaves_a_preview_whose_save_is_on_its_way(self):
        # N1: only a part of the save has arrived. Opening does not wait for the rest, and the
        # text is there afterwards.
        old = self._open()
        url = f"/api/manuscript?world={old}"
        _, envelope, headers = self.server.json("GET", url)
        envelope["payload"]["chapters"][0]["body"] += " Ein neuer Satz."
        body = json.dumps(envelope).encode("utf-8")
        saving = http.client.HTTPConnection("127.0.0.1", self.server.port, timeout=REQUEST_TIMEOUT)
        self.addCleanup(saving.close)
        saving.putrequest("PUT", url)
        saving.putheader("Content-Type", "application/json")
        saving.putheader("Content-Length", str(len(body)))
        saving.putheader("If-Match", headers["ETag"])
        saving.endheaders(body[:10])
        writes = self.server.application.active_writes
        deadline = time.monotonic() + REQUEST_TIMEOUT
        underway = False
        while not underway and time.monotonic() < deadline:
            with writes.paused(old) as idle:
                underway = not idle
            time.sleep(0.01)
        self.assertTrue(underway, "the save never arrived")

        new = self._open_after([old], lambda: None)  # answers while the save is still held
        self.assertTrue(self._file(new).exists())
        saving.send(body[10:])
        response = saving.getresponse()
        self.assertEqual(response.status, 200, response.read())
        kept = self.server.json("GET", url)[1]["payload"]["chapters"][0]["body"]
        self.assertTrue(kept.endswith(" Ein neuer Satz."), kept)

    def test_the_quota_is_asked_and_the_world_made_in_one_section(self):
        # Released in between, a second request could pass the same quota.
        application = self.server.application
        lock = _CountingLock(application.lock)
        sections: list = []
        ask, make = worlds_routes.refuse_over_quota, self.examples.open

        def asked(*args):
            sections.append(("quota", lock.section, lock.held))
            return ask(*args)

        def made(*args):
            sections.append(("create", lock.section, lock.held))
            return make(*args)

        with (
            patch.object(application, "lock", lock),
            patch.object(worlds_routes, "refuse_over_quota", asked),
            patch.object(self.examples, "open", made),
        ):
            self._open()
        self.assertEqual([step for step, _, _ in sections], ["quota", "create"])
        self.assertTrue(all(held for _, _, held in sections), sections)
        self.assertEqual(sections[0][1], sections[1][1], sections)

    def test_an_id_in_capitals_reaches_no_world_and_so_needs_no_lock_of_its_own(self):
        # On Windows both spellings would name the same file; only the lower one is an id.
        world_id = self._open()
        shouted = world_id.upper()
        self.assertNotEqual(shouted, world_id)
        self.assertEqual(self.server.json("GET", f"/api/manuscript?world={shouted}")[0], 400)
        status, answer, _ = self.server.json("POST", "/api/worlds/discard-preview", {"id": shouted})
        self.assertNotEqual((status, answer.get("discarded")), (200, True), answer)
        for path in ("delete", "purge", "purge-damaged"):
            with self.subTest(route=path):
                self.server.json("POST", f"/api/worlds/{path}", {"id": shouted})
                self.assertTrue(self._file(world_id).exists())
        status, _, _ = self.server.json(
            "POST",
            "/api/backups/damaged/restore",
            {"worldId": shouted, "source": "local", "ref": "x"},
        )
        self.assertEqual(status, 400)
        access = ApplicationAssistantWorldAccess(
            self.server.application.application.assistant, self.server.application.world_lifecycle
        )
        self.assertFalse(access.exists(config.LOCAL_OWNER, shouted))
        self.assertEqual(self.server.json("GET", f"/api/manuscript?world={world_id}")[0], 200)


class DamagedRestoreLockTests(unittest.TestCase):
    """F-502-2: the route takes the lock of the world it restores, from the server's own table."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        environment = patch.dict(
            os.environ, {"QUILTOR_HOST": "127.0.0.1", "QUILTOR_PUBLIC_URL": ""}
        )
        environment.start()
        self.addCleanup(environment.stop)
        self.server = _Server(Path(self.temp.name))
        self.addCleanup(self.temp.cleanup)
        self.addCleanup(self.server.close)

    def test_restoring_a_damaged_world_waits_for_a_lookup_of_that_world(self):
        world_id = self.server.json(
            "POST", "/api/worlds/create", {"title": "Beschädigt", "backupUrl": ""}
        )[1]["world"]["id"]
        restored: list = []
        answers: list = []

        def restore(asked_id, *_args, **_kwargs):
            restored.append(asked_id)
            return {"ok": True}

        def ask():
            body = {"worldId": world_id, "source": "version", "ref": "x"}
            answers.append(self.server.json("POST", "/api/backups/damaged/restore", body)[0])

        # What restoring does is tested in test_damaged_world_recovery; here only when it starts.
        damaged = self.server.application.application.damaged_worlds
        with patch.object(damaged, "restore", restore):
            asking = threading.Thread(target=ask, daemon=True)
            with self.server.application.world_lifecycle.holding(world_id):
                asking.start()
                asking.join(0.5)
                self.assertEqual((restored, answers), ([], []), "it did not wait for the lookup")
            asking.join(REQUEST_TIMEOUT)
        self.assertEqual((restored, answers), ([world_id], [200]))


class BackupLoginLookupTests(unittest.TestCase):
    """F-502-1: asking for the login of a world's backup server opens that world."""

    ROUTES = (
        ("GET", "/api/backup/login"),
        ("POST", "/api/backup/login"),
        ("POST", "/api/backup/logout"),
    )

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        environment = patch.dict(
            os.environ, {"QUILTOR_HOST": "127.0.0.1", "QUILTOR_PUBLIC_URL": ""}
        )
        environment.start()
        self.addCleanup(environment.stop)
        self.root = Path(self.temp.name)
        self.server = _Server(self.root)
        self.addCleanup(self.temp.cleanup)
        self.addCleanup(self.server.close)
        self.paths = config.SQLitePaths.from_data_directory(self.root)
        self.backups = self.server.application.application.backups

    def _preview(self) -> str:
        return self.server.json("POST", "/api/worlds/open-example", {"lang": "de"})[1]["world"][
            "id"
        ]

    def _world(self) -> str:
        return self.server.json(
            "POST", "/api/worlds/create", {"title": "Entfernt", "backupUrl": ""}
        )[1]["world"]["id"]

    def _leave(self, world_id: str) -> list[int]:
        return [self.server.json("POST", "/api/worlds/discard-preview", {"id": world_id})[0]]

    def _purge(self, world_id: str) -> list[int]:
        return [
            self.server.json("POST", f"/api/worlds/{command}", {"id": world_id})[0]
            for command in ("delete", "purge")
        ]

    def test_a_world_removed_while_its_login_is_asked_for_stays_gone(self):
        initialize = worlds_adapter.schema.initialize
        for method, path in self.ROUTES:
            for make, remove in ((self._preview, self._leave), (self._world, self._purge)):
                with self.subTest(route=f"{method} {path}", removed=remove.__name__):
                    world_id = make()
                    reached, go = threading.Event(), threading.Event()

                    def paused(*args, _reached=reached, _go=go, **kwargs):
                        if not _reached.is_set():  # the first to open it is the login
                            _reached.set()
                            _go.wait(REQUEST_TIMEOUT)
                        return initialize(*args, **kwargs)

                    asked: list[int] = []
                    removed: list[int] = []

                    def ask(_asked=asked, _method=method, _url=f"{path}?world={world_id}"):
                        _asked.append(self.server.json(_method, _url, {})[0])

                    def take_away(_removed=removed, _remove=remove, _id=world_id):
                        _removed.extend(_remove(_id))

                    with (
                        patch.object(self.backups, "default_endpoint", lambda: ""),
                        patch.object(worlds_adapter.schema, "initialize", paused),
                    ):
                        asking = threading.Thread(target=ask, daemon=True)
                        asking.start()
                        self.assertTrue(reached.wait(REQUEST_TIMEOUT), "the login never paused")
                        leaving = threading.Thread(target=take_away, daemon=True)
                        leaving.start()
                        leaving.join(0.5)  # it waits for the login's lookup
                        go.set()
                        asking.join(REQUEST_TIMEOUT)
                        leaving.join(REQUEST_TIMEOUT)
                    self.assertEqual(len(asked), 1)
                    self.assertEqual(set(removed), {200})
                    self.assertFalse((self.paths.worlds / f"{world_id}.sqlite3").exists())
                    listed = self.server.json("GET", "/api/worlds")[1]["worlds"]
                    self.assertNotIn(world_id, [world["id"] for world in listed])

    def test_the_login_server_is_asked_without_any_lock(self):
        world_id = self._world()
        application = self.server.application
        held: list = []

        def asked(answer):
            def call(*_args):
                held.append((application.lock.locked(), dict(application.world_lifecycle._entries)))
                return answer

            return call

        with (
            patch.object(self.backups, "default_endpoint", lambda: "https://backup.invalid"),
            patch.object(self.backups, "login_status", asked({"signedIn": False})),
            patch.object(self.backups, "begin_login", asked("https://login.invalid")),
            patch.object(self.backups, "end_login", asked(None)),
        ):
            for method, path in self.ROUTES:
                answer = self.server.json(method, f"{path}?world={world_id}", {})
                self.assertEqual(answer[0], 200, answer)
        self.assertEqual(held, [(False, {})] * 3)


class _CountingLock:
    """The application lock, and how often it has been taken."""

    def __init__(self, lock) -> None:
        self._lock = lock
        self.section = 0
        self.held = False

    def __enter__(self):
        self._lock.acquire()
        self.section += 1
        self.held = True
        return self

    def __exit__(self, *_error):
        self.held = False
        self._lock.release()


class WorkerLookupTests(unittest.TestCase):
    """F-501-3: the assistant worker looks worlds up outside HTTP, before and after a job."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        environment = patch.dict(
            os.environ, {"QUILTOR_HOST": "127.0.0.1", "QUILTOR_PUBLIC_URL": ""}
        )
        environment.start()
        self.addCleanup(environment.stop)
        self.root = Path(self.temp.name)
        self.server = _Server(self.root)
        self.addCleanup(self.temp.cleanup)
        self.addCleanup(self.server.close)
        self.paths = config.SQLitePaths.from_data_directory(self.root)

    def test_the_server_hands_its_lifecycle_lock_to_the_assistant(self):
        from quiltor.bootstrap import build_identity, build_web_application
        from quiltor.bootstrap.application import AssistantServices
        from tests.python.web_support import make_directories

        handed: dict = {}

        def capture(**kwargs):
            handed.update(kwargs)
            return AssistantServices(MagicMock(), MagicMock())

        with patch("quiltor.bootstrap.web.build_assistant_services", side_effect=capture):
            application = build_web_application(
                identity=build_identity(False),
                app_directories=make_directories(self.root / "other"),
            )
        self.addCleanup(application.close)
        self.assertIs(handed["lifecycle"], application.world_lifecycle)
        self.assertIs(handed["lock"], application.lock)

    def test_a_preview_left_while_the_worker_looks_it_up_stays_gone(self):
        application = self.server.application
        access = ApplicationAssistantWorldAccess(
            application.application.assistant, application.world_lifecycle
        )
        cases = (
            ("exists", worlds_adapter.schema, "initialize", lambda a, o, w: a.exists(o, w)),
            (
                "exists",
                worlds_adapter.SQLiteWorldRepository,
                "paths_for",
                lambda a, o, w: a.exists(o, w),
            ),
            ("revisions", worlds_adapter.schema, "initialize", lambda a, o, w: a.revisions(o, w)),
            ("revision", worlds_adapter.schema, "initialize", lambda a, o, w: a.revision(o, w)),
        )
        for name, target, attribute, call in cases:
            with self.subTest(call=name, pause=attribute):
                status, payload, _ = self.server.json(
                    "POST", "/api/worlds/open-example", {"lang": "de"}
                )
                self.assertEqual(status, 200, payload)
                world_id = payload["world"]["id"]
                owner = world_catalog.get_world_owner(world_id, paths=self.paths)
                reached, go = threading.Event(), threading.Event()
                original = getattr(target, attribute)

                def paused(*args, _original=original, _reached=reached, _go=go):
                    if threading.current_thread().name == "assistant-worker":
                        _reached.set()
                        _go.wait(REQUEST_TIMEOUT)
                    return _original(*args)

                left: list = []
                with patch.object(target, attribute, paused):
                    worker = threading.Thread(
                        name="assistant-worker",
                        target=lambda c=call, o=owner, w=world_id: _attempt(
                            lambda: c(access, o, w)
                        ),
                    )
                    worker.start()
                    self.assertTrue(reached.wait(REQUEST_TIMEOUT), "the lookup never paused")
                    leaving = threading.Thread(
                        target=lambda w=world_id, left=left: left.append(
                            self.server.json("POST", "/api/worlds/discard-preview", {"id": w})[1]
                        )
                    )
                    leaving.start()
                    leaving.join(0.5)  # it waits for the worker's lookup
                    go.set()
                    worker.join(REQUEST_TIMEOUT)
                    leaving.join(REQUEST_TIMEOUT)
                self.assertTrue(left and left[0]["discarded"], left)
                self.assertFalse((self.paths.worlds / f"{world_id}.sqlite3").exists())
                listed = self.server.json("GET", "/api/worlds")[1]["worlds"]
                self.assertNotIn(world_id, [world["id"] for world in listed])
                later = self.server.json("GET", f"/api/manuscript?world={world_id}")[0]
                self.assertEqual(later, 404)


class _RealServer(_Server):
    """The server as it ships: the real assistant services, no patch (F-501-5)."""

    def __init__(self, root: Path) -> None:  # the parent patches build_assistant_services
        from quiltor.bootstrap import build_identity, build_web_application
        from quiltor.hosts.web import server
        from tests.python.web_support import make_directories

        self.application = build_web_application(
            identity=build_identity(False),
            app_directories=make_directories(root / "data"),
        )
        self.application.prepare()
        self.httpd = server.Server(("127.0.0.1", 0), server.Handler, self.application)
        self.port = self.httpd.server_address[1]
        self.stop_server = serve(self.httpd)


class ProductWiringTests(unittest.TestCase):
    """F-501-5: the worker's lock and its order, on the objects the product builds."""

    TIMEOUT = 8.0

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        environment = patch.dict(
            os.environ, {"QUILTOR_HOST": "127.0.0.1", "QUILTOR_PUBLIC_URL": ""}
        )
        environment.start()
        self.addCleanup(environment.stop)
        self.root = Path(self.temp.name)
        self.server = _RealServer(self.root)
        self.hung = False
        self.addCleanup(self.temp.cleanup)
        # A deadlock leaves threads holding the locks; closing would hang behind them.
        self.addCleanup(lambda: None if self.hung else self.server.close())
        self.paths = config.SQLitePaths.from_data_directory(self.root / "data")

    def test_the_worker_and_its_log_use_the_servers_lifecycle_lock(self):
        application = self.server.application
        jobs = application.assistant_jobs
        access, log = jobs.world_access, jobs.interaction_logger
        assert isinstance(access, ApplicationAssistantWorldAccess)
        assert isinstance(log, LockedAssistantInteractionLogger)
        self.assertIs(access._lifecycle, application.world_lifecycle)
        self.assertIs(log._lifecycle, application.world_lifecycle)
        self.assertIs(log._lock, application.lock)

    def test_the_real_server_keeps_its_runtime_inside_the_test_folder(self):
        # F-501-6: with the data folder at the test root, the runtime lay beside it in %TEMP%
        # and a real start ran %TEMP%\runtime\llama-server.exe with the user's model.
        root = self.root.resolve()
        self.assertTrue(
            self.server.application.assistant_services.runtime.base.resolve().is_relative_to(root)
        )
        self.assertTrue(
            self.server.application.assistant_services.runtime.data.resolve().is_relative_to(root)
        )

    def test_recording_while_a_preview_is_being_left_does_not_deadlock(self):
        # Leaving holds the world's lock and is about to take app.lock; the worker records.
        # Taken as lifecycle, then app.lock, both go through; the other way round they wait
        # on each other for good.
        application = self.server.application
        status, payload, _ = self.server.json("POST", "/api/worlds/open-example", {"lang": "de"})
        self.assertEqual(status, 200, payload)
        world_id = payload["world"]["id"]
        owner = world_catalog.get_world_owner(world_id, paths=self.paths)
        assert owner is not None
        inside, go = threading.Event(), threading.Event()
        holding = WorldLifecycleLocks.holding

        @contextlib.contextmanager
        def paused(locks, held_id):
            with holding(locks, held_id):
                if threading.current_thread().name != "assistant-worker":
                    inside.set()  # leaving holds the world's lock; app.lock comes next
                    go.wait(self.TIMEOUT)
                yield

        left: list = []
        recorded: list = []
        with patch.object(WorldLifecycleLocks, "holding", paused):
            leaving = threading.Thread(
                target=lambda: left.append(
                    self.server.json("POST", "/api/worlds/discard-preview", {"id": world_id})[:2]
                ),
                daemon=True,
            )
            leaving.start()
            self.assertTrue(inside.wait(self.TIMEOUT), "leaving never paused")
            worker = threading.Thread(
                name="assistant-worker",
                target=lambda: recorded.append(
                    _attempt_value(
                        lambda: application.assistant_jobs.interaction_logger.record(
                            "Frage", {"answer": "x"}, owner_sub=owner, world_id=world_id
                        )
                    )
                ),
                daemon=True,
            )
            worker.start()
            time.sleep(0.5)  # the worker reaches its locks
            go.set()
            leaving.join(self.TIMEOUT)
            worker.join(self.TIMEOUT)
        self.hung = leaving.is_alive() or worker.is_alive()
        self.assertFalse(self.hung, "leaving and recording wait on each other (lock order)")
        self.assertEqual(left[0][0], 200, left)

    def test_restoring_recording_and_leaving_at_once_never_hang(self):
        application = self.server.application
        created = self.server.json(
            "POST", "/api/worlds/create", {"title": "Dauerlauf", "backupUrl": ""}
        )[1]["world"]["id"]
        owner = world_catalog.get_world_owner(created, paths=self.paths)
        assert owner is not None
        jobs = application.assistant_jobs
        preview: list[str] = []
        stop = threading.Event()
        rounds = {"restore": 0, "record": 0, "leave": 0}
        wrong: list = []

        def restore():
            # As the restore route does it: a lookup, then a long hold of application.lock.
            while not stop.is_set():
                status = self.server.json("GET", f"/api/manuscript?world={created}")[0]
                if status != 200:
                    wrong.append(("restore", status))
                with application.lock:
                    time.sleep(0.01)
                rounds["restore"] += 1

        def record():
            while not stop.is_set():
                # Mostly the preview about to be left: only there can the two orders meet.
                for world_id in (*preview[-1:] * 4, created):
                    _attempt(lambda w=world_id: jobs.world_access.revisions(owner, w))
                    _attempt(
                        lambda w=world_id: jobs.interaction_logger.record(
                            "Frage", {"answer": "x"}, owner_sub=owner, world_id=w
                        )
                    )
                rounds["record"] += 1

        def leave():
            while not stop.is_set():
                status, answer, _ = self.server.json(
                    "POST", "/api/worlds/open-example", {"lang": "de"}
                )
                if status != 200:
                    wrong.append(("open", status))
                    continue
                preview.append(answer["world"]["id"])
                time.sleep(0.05)  # the workers turn to it and queue for application.lock
                status, answer, _ = self.server.json(
                    "POST", "/api/worlds/discard-preview", {"id": preview[-1]}
                )
                if (status, answer.get("discarded")) != (200, True):
                    wrong.append(("discard", status, answer))
                rounds["leave"] += 1

        threads = [
            threading.Thread(target=self._noting(wrong, run), daemon=True)
            for run in (restore, record, record, leave)
        ]
        for thread in threads:
            thread.start()
        # Ten previews left: enough for a reversed order to meet its counterpart.
        enough = time.monotonic() + 2 * self.TIMEOUT
        while rounds["leave"] < 10 and time.monotonic() < enough:
            time.sleep(0.05)
        stop.set()
        deadline = time.monotonic() + self.TIMEOUT
        for thread in threads:
            thread.join(max(0, deadline - time.monotonic()))
        self.hung = any(thread.is_alive() for thread in threads)
        self.assertFalse(self.hung, f"the threads wait on each other: {rounds}")
        self.assertEqual(wrong, [])
        self.assertTrue(all(rounds.values()), rounds)
        listed = self.server.json("GET", "/api/worlds")[1]["worlds"]
        self.assertEqual([world["id"] for world in listed], [created])

    @staticmethod
    def _noting(wrong, run):
        def target():
            try:
                run()
            except Exception as error:  # a request that timed out behind a deadlock
                wrong.append((run.__name__, repr(error)))

        return target


def _attempt(call):
    # A lookup of a world that is gone may raise; only what it leaves behind is asked.
    with contextlib.suppress(Exception):
        call()


def _attempt_value(call):
    try:
        return ("ok", call())
    except Exception as error:  # a record for a world that is gone may refuse
        return ("raised", type(error).__name__)


if __name__ == "__main__":
    unittest.main()
