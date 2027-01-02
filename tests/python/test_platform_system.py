"""The OS adapters and the rule their boundary exists to enforce.

Two jobs here. First, check that the Windows and Linux implementations are
actually complete -- they are never imported on the Mac this is usually run on,
so nothing else would notice a missing function until someone shipped a build.
Second, enforce that no module outside infrastructure/platform and its
selector branches on the OS --
a rule that only holds if something checks it, since each branch elsewhere
looks like a small correct decision on its own.
"""

import ast
import builtins
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import MagicMock, patch

import _isolation  # noqa: F401

from quiltor.infrastructure.platform import system
from quiltor.infrastructure.platform.adapters import linux, macos, windows
from quiltor.infrastructure.platform.adapters.no_follow import (
    DescriptorFolders,
    hold_directory_by_path,
)
from quiltor.infrastructure.platform.ports.system import SystemAdapter

REPO_ROOT = Path(__file__).resolve().parents[2]
SYSTEM_ROOTS = (
    REPO_ROOT / "src" / "quiltor" / "infrastructure" / "platform" / "adapters",
    REPO_ROOT / "src" / "quiltor" / "infrastructure" / "platform" / "system.py",
)

#: Names that mean "this code is deciding something based on the OS".
OS_BRANCH_NAMES = {"platform", "machine", "mac_ver", "win32_ver", "libc_ver", "uname"}

#: Everything Python we ship or run. Excludes build output and virtualenvs.
SOURCE_DIRS = ("src", "apps", "distribution", "services", "tools", "tests")
SOURCE_FILES: tuple[str, ...] = ()


def _make(folder: Path) -> None:
    with system.hold_directory_no_follow(folder):
        pass


def _python_sources() -> list[Path]:
    found = [REPO_ROOT / name for name in SOURCE_FILES]
    for directory in SOURCE_DIRS:
        found.extend(sorted((REPO_ROOT / directory).rglob("*.py")))
    return [
        path
        for path in found
        if path.exists()
        and "__pycache__" not in path.parts
        # ``distribution/.build`` contains disposable build environments and
        # extracted smoke-test wheels.  They are outputs, not repository
        # sources, and may legitimately contain platform branches in pip,
        # hatchling, or in Quiltor's already-approved platform adapters.
        and ".build" not in path.parts
    ]


class ContractCompletenessTests(unittest.TestCase):
    """Every OS module has to satisfy the same surface, checked on whatever
    machine happens to run the suite rather than only on its own OS."""

    def test_every_os_module_satisfies_the_contract(self):
        for module in (macos, windows, linux):
            with self.subTest(module=module.__name__):
                self.assertIsInstance(module, SystemAdapter)

    def test_what_the_system_says_about_renaming_onto_a_file_is_what_this_system_does(self):
        """`os.rename` refuses an existing target on Windows and replaces it elsewhere. The
        publication of a world rests on that (T-431); the claim is checked against the real
        call, so a wrong adapter value fails on the machine whose behaviour it misstates."""
        import os
        import tempfile

        with tempfile.TemporaryDirectory() as folder:
            staged, target = Path(folder) / "staged", Path(folder) / "target"
            staged.write_bytes(b"new")
            target.write_bytes(b"old")
            try:
                os.rename(staged, target)
                refused = False
            except FileExistsError:
                refused = True
            self.assertEqual(system.RENAME_REFUSES_EXISTING_TARGET, refused)
            self.assertEqual(target.read_bytes(), b"old" if refused else b"new")
        self.assertTrue(windows.RENAME_REFUSES_EXISTING_TARGET)
        self.assertFalse(linux.RENAME_REFUSES_EXISTING_TARGET)
        self.assertFalse(macos.RENAME_REFUSES_EXISTING_TARGET)

    def test_what_the_system_says_about_making_folders_is_what_this_python_can_do(self):
        """Folders are made by descriptor only where Python offers `dir_fd` and `O_NOFOLLOW`
        (T-642); Windows has neither, so there the claim is False. The flag to open a folder for
        search only is no part of the claim: without it the folder is opened for reading."""
        import os

        can = {os.open, os.mkdir, os.rename, os.unlink} <= os.supports_dir_fd and hasattr(
            os, "O_NOFOLLOW"
        )
        self.assertEqual(system.MAKES_DIRECTORIES_WITHOUT_FOLLOWING_LINKS, can)
        self.assertFalse(windows.MAKES_DIRECTORIES_WITHOUT_FOLLOWING_LINKS)
        self.assertTrue(linux.MAKES_DIRECTORIES_WITHOUT_FOLLOWING_LINKS)
        self.assertTrue(macos.MAKES_DIRECTORIES_WITHOUT_FOLLOWING_LINKS)

    @unittest.skipUnless(
        system.MAKES_DIRECTORIES_WITHOUT_FOLLOWING_LINKS, "folders are made by path here"
    )
    def test_a_folder_is_made_but_never_behind_a_link(self):
        import errno
        import tempfile

        with tempfile.TemporaryDirectory() as folder:
            # Resolved: on macOS the temporary folder lies behind a link (/var).
            root = Path(folder).resolve()
            _make(root / "a" / "b")
            _make(root / "a" / "b")
            self.assertTrue((root / "a" / "b").is_dir())

            outside, link, file = root / "outside", root / "link", root / "file"
            outside.mkdir()
            link.symlink_to(outside, target_is_directory=True)
            file.write_bytes(b"")
            for path in (link, link / "c", link / "c" / "d", file / "c"):
                with self.subTest(path=path.relative_to(root).as_posix()):
                    with self.assertRaises(OSError) as refused:
                        _make(path)
                    self.assertIn(refused.exception.errno, (errno.ELOOP, errno.ENOTDIR))
            self.assertEqual(list(outside.iterdir()), [])

    @unittest.skipUnless(
        system.MAKES_DIRECTORIES_WITHOUT_FOLLOWING_LINKS, "folders are made by path here"
    )
    def test_a_python_without_the_search_flag_still_follows_no_link(self):
        """CPython names `O_SEARCH` only where the macOS SDK it was built with has it; the walk
        then ended every backup in an AttributeError (F-642s4-1)."""
        import errno
        import os
        import tempfile

        search = getattr(system.hold_directory_no_follow, "search", "")
        if hasattr(os, search):
            self.addCleanup(setattr, os, search, getattr(os, search))
            delattr(os, search)
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder).resolve()
            _make(root / "a" / "b")
            self.assertTrue((root / "a" / "b").is_dir())
            outside, link = root / "outside", root / "link"
            outside.mkdir()
            link.symlink_to(outside, target_is_directory=True)
            with self.assertRaises(OSError) as refused:
                _make(link / "c")
            self.assertIn(refused.exception.errno, (errno.ELOOP, errno.ENOTDIR))
            self.assertEqual(list(outside.iterdir()), [])

    def test_a_held_folder_is_written_in_the_same_way_by_path_and_by_descriptor(self):
        import os
        import tempfile

        for hold in (hold_directory_by_path, system.hold_directory_no_follow):
            with self.subTest(hold=hold), tempfile.TemporaryDirectory() as temporary:
                folder = Path(temporary).resolve() / "a" / "b"
                with hold(folder) as held:
                    held.put("put", b"old", prefix=".staged-")
                    held.put("put", b"new", prefix=".staged-")
                    with (
                        patch.object(os, "replace", side_effect=PermissionError(13, "held")),
                        self.assertRaises(PermissionError),
                    ):
                        held.put("put", b"never", prefix=".staged-")
                    for text in (b"one", b"two"):
                        with held.open("changed", "r+b") as handle:
                            handle.write(text)
                        with held.open("grown", "a+b") as handle:
                            handle.write(text)
                self.assertEqual(
                    {path.name: path.read_bytes() for path in folder.iterdir()},
                    {"put": b"new", "changed": b"two", "grown": b"onetwo"},
                )

    @unittest.skipUnless(
        system.MAKES_DIRECTORIES_WITHOUT_FOLLOWING_LINKS, "folders are held by path here"
    )
    def test_a_held_folder_stays_the_one_that_was_looked_at(self):
        """T-651: a link in place of the folder, of a parent or of the file gets nothing."""
        import errno
        import tempfile

        for swapped in ("a", "a/b"):
            with self.subTest(swapped), tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary).resolve()
                outside = root / "outside"
                (outside / "b").mkdir(parents=True)
                with system.hold_directory_no_follow(root / "a" / "b") as held:
                    (root / swapped).rename(root / "moved")
                    (root / swapped).symlink_to(outside, target_is_directory=True)
                    held.put("put", b"text", prefix=".staged-")
                    with held.open("grown", "a+b") as handle:
                        handle.write(b"text")
                    (root / "moved" / ("b" if swapped == "a" else "") / "link").symlink_to(
                        outside / "file"
                    )
                    with self.assertRaises(OSError) as refused:
                        held.open("link", "a+b")
                    self.assertEqual(refused.exception.errno, errno.ELOOP)
                self.assertEqual(list(outside.rglob("*")), [outside / "b"])

    def test_macos_opens_a_folder_for_search_where_python_has_no_name_for_it(self):
        """The Python of the shipped macOS app has no `os.O_SEARCH`, but the kernel knows it."""
        from types import SimpleNamespace

        from quiltor.infrastructure.platform.adapters import no_follow

        names = {"O_RDONLY": 0, "O_DIRECTORY": 0x100000}
        for platform, more, expected in (
            ("darwin", {}, 0x40100000),
            ("darwin", {"O_SEARCH": 7}, 7),
            ("linux", {}, 0),
        ):
            with (
                self.subTest(platform=platform, more=more),
                patch.object(no_follow, "os", SimpleNamespace(**names, **more)),
                patch.object(no_follow, "sys", SimpleNamespace(platform=platform)),
            ):
                self.assertEqual(no_follow.search_flag("O_SEARCH"), expected)

    def test_each_system_makes_folders_the_way_it_claims(self):
        """Checked on every system, so a wrong macOS wiring fails in the Linux gate too (F-642s3-3).
        A folder one may only pass is opened with O_PATH on Linux and O_SEARCH on macOS."""
        self.assertEqual(linux.hold_directory_no_follow, DescriptorFolders("O_PATH"))
        self.assertEqual(macos.hold_directory_no_follow, DescriptorFolders("O_SEARCH"))
        self.assertIs(windows.hold_directory_no_follow, hold_directory_by_path)
        for module in (linux, macos, windows):
            with self.subTest(module=module.__name__):
                self.assertEqual(
                    module.MAKES_DIRECTORIES_WITHOUT_FOLLOWING_LINKS,
                    isinstance(module.hold_directory_no_follow, DescriptorFolders),
                )

    @unittest.skipUnless(
        system.MAKES_DIRECTORIES_WITHOUT_FOLLOWING_LINKS, "folders are made by path here"
    )
    def test_a_link_put_in_place_right_after_mkdir_gets_nothing(self):
        import errno
        import os
        import tempfile

        from quiltor.infrastructure.platform.adapters import no_follow

        real_mkdir = os.mkdir
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder).resolve()
            outside = root / "outside"
            outside.mkdir()

            def mkdir_then_swap(name, mode=0o777, *, dir_fd=None):
                real_mkdir(name, mode, dir_fd=dir_fd)
                if name == "b":
                    os.rmdir(name, dir_fd=dir_fd)
                    os.symlink(outside, name, dir_fd=dir_fd)

            with (
                patch.object(no_follow.os, "mkdir", mkdir_then_swap),
                self.assertRaises(OSError) as refused,
            ):
                _make(root / "a" / "b" / "c")
            self.assertIn(refused.exception.errno, (errno.ELOOP, errno.ENOTDIR))
            self.assertTrue((root / "a" / "b").is_symlink(), "the link was never put in place")
            self.assertEqual(list(outside.iterdir()), [])

    @unittest.skipUnless(
        system.MAKES_DIRECTORIES_WITHOUT_FOLLOWING_LINKS, "folders are made by path here"
    )
    def test_a_folder_is_made_below_an_ancestor_one_may_only_pass(self):
        """mkdir by path needs only the right to pass an ancestor; so must the walk (F-642s1-1).
        Root may read everything, so as root the walk runs as uid 65534."""
        import os
        import subprocess
        import sys
        import tempfile

        with tempfile.TemporaryDirectory() as folder:
            passable = Path(folder).resolve()
            data = passable / "data"
            data.mkdir()
            # The Windows stubs have neither; the test skips there.
            as_root = os.geteuid() == 0  # pyright: ignore[reportAttributeAccessIssue]
            if as_root:
                os.chown(data, 65534, 65534)  # pyright: ignore[reportAttributeAccessIssue]
            target = data / "history" / "world-a"
            passable.chmod(0o711 if as_root else 0o311)
            try:
                # The walker may not list the ancestor, else this proves nothing.
                code = "\n".join(
                    (
                        "import os, sys",
                        "from pathlib import Path",
                        # As in the Python of the shipped macOS app, which must pass too.
                        "if hasattr(os, 'O_SEARCH'): del os.O_SEARCH",
                        "from quiltor.infrastructure.platform import system",
                        "try:",
                        "    os.listdir(sys.argv[1])",
                        "except PermissionError:",
                        "    print('unreadable')",
                        "with system.hold_directory_no_follow(Path(sys.argv[2])) as held:",
                        "    held.put('file', b'text', prefix='.staged-')",
                    )
                )
                done = subprocess.run(
                    [sys.executable, "-c", code, str(passable), str(target)],
                    capture_output=True,
                    text=True,
                    env={**os.environ, "PYTHONPATH": os.pathsep.join(sys.path)},
                    user=65534 if as_root else None,
                )
                self.assertEqual(done.stdout.strip(), "unreadable", done.stderr)
                self.assertEqual(done.returncode, 0, done.stderr)
                self.assertEqual((target / "file").read_bytes(), b"text")
            finally:
                passable.chmod(0o700)

    def test_the_sandbox_container_id_is_what_marks_a_mac_app_store_build(self):
        """macOS exports APP_SANDBOX_CONTAINER_ID into every sandboxed process,
        and the App Sandbox is mandatory for Store apps -- so its presence is
        the signal, and one build behaves correctly in either context with no
        compile-time flag.

        Called on the module rather than through backend.system, which selects
        by the running OS: this is a claim about macOS and has to hold when the
        suite runs on Linux, as it does in CI. Reading an environment variable
        needs no Mac. Linux answers False regardless, because no Linux store
        build exists."""
        with patch.dict(
            "os.environ", {"APP_SANDBOX_CONTAINER_ID": "app.quiltor.desktop"}, clear=True
        ):
            self.assertTrue(macos.in_os_app_package())
            self.assertFalse(linux.in_os_app_package())
        with patch.dict("os.environ", {}, clear=True):
            self.assertFalse(macos.in_os_app_package())

    def test_every_os_module_implements_the_whole_surface(self):
        """isinstance() against a runtime_checkable Protocol only checks that the
        names exist, and only for the members it can see -- so spell the surface
        out and check each module has all of it."""
        surface = [name for name in vars(SystemAdapter).get("__annotations__", {})]
        surface += [
            name
            for name in dir(SystemAdapter)
            if not name.startswith("_") and callable(getattr(SystemAdapter, name, None))
        ]
        self.assertIn(
            "app_directories", surface
        )  # guard against the introspection silently finding nothing
        for module in (macos, windows, linux):
            for name in surface:
                with self.subTest(module=module.__name__, member=name):
                    self.assertTrue(hasattr(module, name), f"{module.__name__} is missing {name}")

    def test_the_package_re_exports_the_selected_implementation(self):
        self.assertTrue(callable(system.app_directories))
        self.assertIn(system.os_name(), ("macos", "windows", "linux"))
        self.assertIn(system.machine_arch(), ("arm64", "x64"))

    def test_only_windows_can_lack_its_web_view(self):
        self.assertTrue(windows.WEB_VIEW_CAN_BE_MISSING)
        self.assertFalse(macos.WEB_VIEW_CAN_BE_MISSING or linux.WEB_VIEW_CAN_BE_MISSING)

    def test_the_question_before_the_window_is_in_the_language_of_windows(self):
        import ctypes

        for language, wanted in ((0x0407, "Text"), (0x0C07, "Text"), (0x0409, "text")):
            dll = MagicMock()
            dll.kernel32.GetUserDefaultUILanguage.return_value = language
            dll.user32.MessageBoxW.return_value = 1
            with (
                self.subTest(language=hex(language)),
                patch.object(ctypes, "windll", dll, create=True),
            ):
                self.assertTrue(windows.ask_author("Quiltor", {"de": "Text", "en": "text"}))
                self.assertEqual(dll.user32.MessageBoxW.call_args.args[1:3], (wanted, "Quiltor"))

    def test_on_macos_a_page_message_reaches_our_handler_and_not_pywebviews(self):
        """T-277-F4: an error in pywebview's handler there ends the app. Stand-ins for pyobjc."""

        class NSObject:
            @classmethod
            def alloc(cls):
                return cls()

            def init(self):
                return self

        class Hook(list):
            def __iadd__(self, item):
                self.append(item)
                return self

        handlers: dict[str, Any] = {"jsBridge": "pywebview", "browserDelegate": "pywebview"}
        controller = SimpleNamespace(
            removeScriptMessageHandlerForName_=handlers.pop,
            addScriptMessageHandler_name_=lambda handler, name: handlers.update({name: handler}),
        )
        view = MagicMock()
        view.configuration().userContentController.return_value = controller
        cocoa = SimpleNamespace(BrowserView=SimpleNamespace(instances={}))
        window = SimpleNamespace(uid="master", events=SimpleNamespace(before_show=Hook()))
        modules = {
            "Foundation": SimpleNamespace(NSObject=NSObject),
            "webview": MagicMock(),
            "webview.platforms": MagicMock(),
            "webview.platforms.cocoa": cocoa,
        }
        taken: list[object] = []

        self.addCleanup(macos._page_messages.cache_clear)
        macos._page_messages.cache_clear()
        with patch.dict(sys.modules, modules):
            macos.take_page_messages(window, taken.append)
            (hook,) = window.events.before_show
            # A pywebview that names its windows otherwise: the window opens, and our log says why.
            with self.assertLogs("quiltor", "ERROR") as log:
                hook()
            self.assertEqual(len(log.output), 1)
            self.assertIn("could not be replaced (KeyError)", log.output[0])
            # pywebview builds the window's view only now, before it calls the hook.
            cocoa.BrowserView.instances["master"] = SimpleNamespace(webview=view)
            hook()
        handlers["jsBridge"].userContentController_didReceiveScriptMessage_(
            controller, SimpleNamespace(body=lambda: "a message")
        )
        self.assertEqual(taken, ["a message"])
        self.assertEqual(handlers["browserDelegate"], "pywebview")

    def test_executable_name_differs_only_on_windows(self):
        self.assertEqual(macos.executable_name("llama-server"), "llama-server")
        self.assertEqual(linux.executable_name("llama-server"), "llama-server")
        self.assertEqual(windows.executable_name("llama-server"), "llama-server.exe")

    def test_only_windows_asks_for_spawn_flags(self):
        self.assertEqual(macos.spawn_flags(), 0)
        self.assertEqual(linux.spawn_flags(), 0)

    def test_quarantine_stripping_is_a_no_op_off_macos(self):
        """Must not raise -- installer.py calls it unconditionally now."""
        windows.strip_quarantine(Path("/nonexistent"))
        linux.strip_quarantine(Path("/nonexistent"))

    def test_binding_a_child_lifetime_is_a_no_op_on_posix(self):
        macos.bind_child_lifetime(object())
        linux.bind_child_lifetime(object())

    def test_revealing_a_folder_prefers_nsworkspace_over_the_open_subprocess(self):
        """`/usr/bin/open` is a LaunchServices client the App Sandbox denies.
        NSWorkspace is permitted and needs no entitlement."""
        folder = Path("quiltor-data")
        workspace = MagicMock()
        appkit = MagicMock()
        appkit.NSWorkspace.sharedWorkspace.return_value = workspace
        with patch.dict("sys.modules", {"AppKit": appkit}):
            with patch("quiltor.infrastructure.platform.adapters.macos.subprocess.run") as spawned:
                macos.reveal_in_file_manager(folder)
        spawned.assert_not_called()
        workspace.activateFileViewerSelectingURLs_.assert_called_once()

    def test_revealing_a_folder_falls_back_when_pyobjc_is_absent(self):
        """A source checkout and the plain CLI have no pyobjc -- it arrives with
        the desktop extra, via pywebview. Those are never sandboxed, so the
        subprocess is still correct there."""
        folder = Path("quiltor-data")
        real_import = builtins.__import__

        def without_appkit(name, *args, **kwargs):
            if name == "AppKit":
                raise ImportError("no pyobjc here")
            return real_import(name, *args, **kwargs)

        with patch.object(builtins, "__import__", without_appkit):
            with patch("quiltor.infrastructure.platform.adapters.macos.subprocess.run") as spawned:
                macos.reveal_in_file_manager(folder)
        self.assertEqual(spawned.call_args.args[0], ["open", str(folder)])


class WindowsProcessStartTests(unittest.TestCase):
    """The Windows start token is what tells a reused PID from its earlier owner (T-494).

    kernel32 is faked so that the claim holds on whatever system runs the suite."""

    def _start_of(self, high: int, low: int) -> str | None:
        def times(_handle, created, *_others):
            created._obj.dwHighDateTime, created._obj.dwLowDateTime = high, low
            return 1

        def still_running(_handle, exit_code):
            exit_code._obj.value = 259
            return 1

        with (
            patch("sys.platform", "win32"),
            patch("ctypes.WinDLL", create=True) as dll,
        ):
            dll.return_value.GetProcessTimes.side_effect = times
            dll.return_value.GetExitCodeProcess.side_effect = still_running
            return windows.process_start(12345)

    def test_processes_created_at_different_times_have_different_starts(self):
        first = self._start_of(1, 5)
        self.assertIsNotNone(first)
        self.assertEqual(self._start_of(1, 5), first)
        later_low, later_high = self._start_of(1, 6), self._start_of(2, 5)
        self.assertEqual(len({first, later_low, later_high}), 3, (first, later_low, later_high))


class NoOsBranchingOutsideThePlatformPackageTests(unittest.TestCase):
    """The rule that makes the platform boundary worth having.

    Its predecessor claimed in a docstring to be the only place branching on
    sys.platform, and by the time it was replaced there were thirteen branches
    in six other modules. A docstring cannot hold a line; this can.
    """

    def _offenders(self, path: Path) -> list[str]:
        tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
        hits = []
        for node in ast.walk(tree):
            # sys.platform
            if (
                isinstance(node, ast.Attribute)
                and node.attr == "platform"
                and isinstance(node.value, ast.Name)
                and node.value.id == "sys"
            ):
                hits.append(f"line {node.lineno}: sys.platform")
            # platform.system() / platform.machine() / ...
            if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute):
                target = node.func
                if (
                    isinstance(target.value, ast.Name)
                    and target.value.id == "platform"
                    and target.attr in OS_BRANCH_NAMES
                ):
                    hits.append(f"line {node.lineno}: platform.{target.attr}()")
        return hits

    def test_nothing_outside_platform_adapters_branches_on_the_os(self):
        offenders = {}
        for path in _python_sources():
            if path == Path(__file__) or any(
                root == path or (root.is_dir() and root in path.parents) for root in SYSTEM_ROOTS
            ):
                continue
            hits = self._offenders(path)
            if hits:
                offenders[str(path.relative_to(REPO_ROOT))] = hits

        self.assertEqual(
            offenders,
            {},
            "\n".join(
                [
                    "OS branching belongs in infrastructure/platform/adapters. Ask it for an answer "
                    "(os_name(), machine_arch(), spawn_flags(), executable_name(), ...) "
                    "or add a member to its contract:",
                    *(f"  {path}: {', '.join(hits)}" for path, hits in sorted(offenders.items())),
                ]
            ),
        )

    def test_the_check_actually_finds_something(self):
        """A scanner that silently matches nothing would pass forever."""
        self.assertTrue(
            any(
                self._offenders(path)
                for root in SYSTEM_ROOTS
                for path in ([root] if root.is_file() else sorted(root.glob("*.py")))
            ),
            "the OS-branch scanner found no branches in the platform adapters",
        )


if __name__ == "__main__":
    unittest.main()
