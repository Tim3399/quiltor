"""Which PDF renderer each build gets.

None of the three can be exercised here -- one needs Node and a downloaded
Chromium, one an installed Chrome, one AppKit and a window server. So these pin
the selection instead, which is the part that decides whether a build reaches
for something its sandbox would refuse.
"""

import importlib.util
import json
import os
import sys
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import _isolation  # noqa: F401

from quiltor.application.errors import PdfExportUnavailable
from quiltor.delivery.http.routes import Request
from quiltor.delivery.http.routes.documents import book_pdf
from quiltor.infrastructure import pdf
from quiltor.infrastructure.pdf import (
    book_document,
    hidden_window,
    node_chromium,
    system_browser,
    webkitgtk,
    webview2,
    wkwebview,
)


class DesktopRendererSelectionTests(unittest.TestCase):
    def _renderer(self, *, os_name: str, environment: dict | None = None):
        with patch.dict(os.environ, environment or {}, clear=True):
            with patch("quiltor.infrastructure.platform.system.os_name", return_value=os_name):
                return pdf.desktop_renderer()

    def test_every_platform_prints_with_its_own_engine(self):
        """No second browser anywhere. The window is already a web view, so the
        PDF matches what the author saw and nothing has to be installed for it
        -- which on Linux is not a nicety: no browser is guaranteed there."""
        for os_name, renderer in (
            ("macos", wkwebview.render),
            ("windows", webview2.render),
            ("linux", webkitgtk.render),
        ):
            with self.subTest(os_name=os_name):
                self.assertIs(self._renderer(os_name=os_name), renderer)

    def test_no_platform_reaches_for_an_installed_browser_by_default(self):
        for os_name in ("macos", "windows", "linux"):
            with self.subTest(os_name=os_name):
                self.assertIsNot(self._renderer(os_name=os_name), system_browser.render)

    def test_the_escape_hatch_restores_the_browser_path(self):
        """Only the macOS native path has been executed. If Windows or Linux
        misbehaves, this gets a working export back without a new build."""
        for os_name in ("macos", "windows", "linux"):
            with self.subTest(os_name=os_name):
                chosen = self._renderer(
                    os_name=os_name, environment={"QUILTOR_PDF_RENDERER": "system_browser"}
                )
                self.assertIs(chosen, system_browser.render)

    def test_an_unknown_override_fails_loudly(self):
        with patch.dict(os.environ, {"QUILTOR_PDF_RENDERER": "chrome"}, clear=True):
            with self.assertRaises(SystemExit):
                pdf.desktop_renderer_name()

    def test_every_native_renderer_is_a_real_module(self):
        """NATIVE_RENDERERS is a name -> name map; a typo would only surface on
        the platform that has it."""
        for os_name, name in pdf.NATIVE_RENDERERS.items():
            with self.subTest(os_name=os_name):
                self.assertIn(name, pdf._BY_NAME)
                self.assertTrue(callable(pdf._BY_NAME[name]))

    def test_the_wkwebview_renderer_reports_missing_system_frameworks_clearly(self):
        """Importable everywhere; pyobjc is only touched inside render(). Off a
        Mac -- or in the dependency-free CI job -- that has to be a readable
        German message rather than an ImportError traceback."""
        if importlib.util.find_spec("AppKit") is not None:
            self.skipTest("pyobjc is installed here, so the fallback cannot be reached")
        with self.assertRaises(RuntimeError) as caught:
            wkwebview.render("http://127.0.0.1:8843/")
        self.assertIn("Markdown", str(caught.exception))

    def test_the_wkwebview_module_imports_without_pyobjc(self):
        """It is imported by src/quiltor/infrastructure/pdf/__init__.py on every platform, so a
        module-level pyobjc import would break Docker and Windows outright."""
        source = (Path(wkwebview.__file__)).read_text(encoding="utf-8")
        header = source.split("def render", 1)[0]
        for framework in ("import AppKit", "import WebKit", "import Foundation", "import objc"):
            with self.subTest(framework=framework):
                self.assertNotIn(f"\n{framework}", header)

    def test_the_objective_c_classes_are_built_once_per_process(self):
        """An Objective-C class name can be registered only once. Rebuilding the
        delegates per render raised

            error('RenderDelegate is overriding existing Objective-C class')

        which made the first book PDF of a session work and every later one fail
        until the app was restarted -- observed in the running desktop app, not
        deduced. Runs anywhere: the factories are only *called* where pyobjc is
        installed, but the caching is what this checks.
        """
        if importlib.util.find_spec("AppKit") is None:
            self.skipTest("the factories need pyobjc to build anything at all")
        for factory in (wkwebview._navigation_delegate, wkwebview._print_sink):
            with self.subTest(factory=factory.__name__):
                self.assertIs(factory(), factory())

    def test_the_readiness_check_is_an_expression_and_locale_independent(self):
        """evaluateJavaScript evaluates an expression, so the check has to be an
        IIFE. And it must not wait on the German aria-label the Chromium path
        uses -- that only works while the UI defaults to German."""
        self.assertTrue(book_document.RENDER_STATE_JS.strip().startswith("(function"))
        self.assertIn("data-book-ready", book_document.RENDER_STATE_JS)
        self.assertIn(".pagedjs_page", book_document.RENDER_STATE_JS)
        self.assertNotIn("Kapiteltext", book_document.RENDER_STATE_JS)

    def test_a_server_process_always_gets_the_node_renderer(self):
        """Docker and a source checkout are always `direct`, and a store build is
        never a server -- so this one does not consult the edition at all."""
        rendered = pdf.server_renderer(Path("render.mjs"), Path("project"))
        self.assertTrue(callable(rendered))

    def test_the_node_renderer_binds_its_script_and_base(self):
        """The factory exists so the contract stays (url, timeout) -> bytes even
        though this renderer needs two paths the host owns."""
        captured = {}

        def fake_run(argv, **kwargs):
            captured["argv"], captured["cwd"] = argv, kwargs.get("cwd")
            raise RuntimeError("stop here -- the invocation is what matters")

        script = Path("renderer") / "render.mjs"
        base = Path("project")
        rendered = node_chromium.renderer(script, base)
        with patch("quiltor.infrastructure.pdf.node_chromium._run", fake_run):
            with self.assertRaises(RuntimeError):
                rendered("http://127.0.0.1:8843/")
        self.assertEqual(captured["argv"][:2], ["node", str(script)])
        self.assertEqual(captured["cwd"], base)

    def test_python_package_without_the_pdf_extra_has_a_typed_unavailable_capability(self):
        with patch("quiltor.infrastructure.pdf.importlib.util.find_spec", return_value=None):
            rendered = pdf.python_package_renderer()
        self.assertIs(rendered, pdf.unavailable.render)
        with self.assertRaises(PdfExportUnavailable) as caught:
            rendered("http://127.0.0.1:8843/")
        self.assertEqual(caught.exception.code, "pdf.unavailable")

    def test_python_package_pdf_extra_selects_the_python_playwright_renderer(self):
        with patch("quiltor.infrastructure.pdf.importlib.util.find_spec", return_value=object()):
            self.assertIs(pdf.python_package_renderer(), system_browser.render)


class _WindowThread:
    """A form whose WebView2 refuses every use outside its own thread, as the real one does."""

    def __init__(self, core) -> None:
        self.here = False
        self.webview = self._Control(self, core)

    class _Control:
        def __init__(self, form, core) -> None:
            self._form = form
            self._core = core

        @property
        def CoreWebView2(self):
            if not self._form.here:
                raise RuntimeError("CoreWebView2 can only be accessed from the UI thread.")
            return self._core

    def Invoke(self, work):
        self.here = True
        try:
            return work()
        finally:
            self.here = False


class WebView2ThreadTests(unittest.TestCase):
    """T-459: every call into WebView2 on the window's own thread, measured on a runner."""

    def setUp(self) -> None:
        delegate = patch.object(webview2, "_delegate", lambda run: run)
        delegate.start()
        self.addCleanup(delegate.stop)
        self.printed: list[str] = []
        self.task = SimpleNamespace(IsCompleted=True, IsFaulted=False, Result=True)

        def print_to_pdf(target, _settings):
            self.printed.append(target)
            return self.task

        self.core = SimpleNamespace(
            Environment=SimpleNamespace(CreatePrintSettings=SimpleNamespace),
            PrintToPdfAsync=print_to_pdf,
        )

    def test_it_prints_on_the_windows_thread(self):
        form = _WindowThread(self.core)
        webview2._print(SimpleNamespace(native=form), Path("book.pdf"), 1, (148.0, 210.0))
        self.assertEqual(self.printed, ["book.pdf"])

    def test_a_missing_component_is_reported_from_the_windows_thread(self):
        form = _WindowThread(None)
        with self.assertRaisesRegex(RuntimeError, "not ready"):
            webview2._print(SimpleNamespace(native=form), Path("book.pdf"), 1, (148.0, 210.0))

    def test_an_error_on_the_windows_thread_reaches_the_caller(self):
        def refused(_target, _settings):
            raise ValueError("the printer said no")

        self.core.PrintToPdfAsync = refused
        form = _WindowThread(self.core)
        with self.assertRaisesRegex(RuntimeError, "the printer said no"):
            webview2._print(SimpleNamespace(native=form), Path("book.pdf"), 1, (148.0, 210.0))

    def test_the_task_is_waited_for_outside_the_windows_thread(self):
        form = _WindowThread(self.core)
        polls: list[bool] = []

        class Task:
            Result = True
            IsFaulted = False

            @property
            def IsCompleted(self):
                polls.append(form.here)
                return len(polls) > 1

        self.task = Task()
        webview2._print(SimpleNamespace(native=form), Path("book.pdf"), 1, (148.0, 210.0))
        self.assertEqual(polls, [False, False])


class BookDocumentContractTests(unittest.TestCase):
    def test_hidden_window_waits_for_explicit_pagination_readiness(self):
        window = SimpleNamespace(
            run_js=lambda script: (
                json.dumps({"value": {"state": "ready"}})
                if book_document.RENDER_STATE_JS in script
                else None
            )
        )
        hidden_window._wait_until_rendered(window, 1)

    def test_hidden_window_fails_immediately_on_pagination_error(self):
        window = SimpleNamespace(run_js=lambda _script: json.dumps({"value": {"state": "error"}}))
        with self.assertRaisesRegex(RuntimeError, "pagination error"):
            hidden_window._wait_until_rendered(window, 1)

    def test_the_last_cause_is_named_after_the_limit(self):
        """F-277s4-2: did not load, did not answer, or the error of the page's own script."""
        waiting = json.dumps({"value": {"state": "waiting"}})
        failed = json.dumps({"error": "TypeError: no book"})
        gone = RuntimeError("Main window failed to start")
        start = r"ready after [\d.]+s\."
        for answers, message in (
            ((None,), start + " The page did not answer the script"),
            ((gone,), start + " The page did not load: Main window failed"),
            ((None, failed), start + " The page's script failed: TypeError: no book"),
            ((failed, None), start + " The page did not answer the script"),
            ((None, waiting), start + "$"),
        ):
            with self.subTest(message=message):
                run_js = MagicMock(side_effect=answers)
                # A clock that only the pauses move, so that the limit comes after the last
                # answer, however slow the machine is.
                passed = [0.0]
                clock = SimpleNamespace(
                    monotonic=lambda passed=passed: passed[0],
                    sleep=lambda seconds, passed=passed: passed.append(passed.pop() + seconds),
                )
                limit = len(answers) * hidden_window.POLL_INTERVAL_SECONDS
                with (
                    patch.object(hidden_window, "time", clock),
                    patch.object(hidden_window, "LAST_SECONDS", 60),
                    self.assertRaisesRegex(RuntimeError, message),
                ):
                    hidden_window._wait_until_rendered(SimpleNamespace(run_js=run_js), limit)
                self.assertEqual(run_js.call_count, len(answers))

    def test_a_blocked_page_ends_the_export_and_its_window(self):
        """F-277s4-1: neither the question nor the closing of the window waits for good."""
        over = threading.Event()
        self.addCleanup(over.set)
        loaded = threading.Event()
        loaded.set()
        # Both end by themselves, so that without the limits this test is red and does not hang.
        window = MagicMock(events=SimpleNamespace(before_load=loaded))
        window.run_js.side_effect = lambda _script: over.wait(6) and None
        window.destroy.side_effect = lambda: over.wait(6)
        webview = SimpleNamespace(create_window=lambda *_args, **_options: window)
        before = time.monotonic()
        with (
            patch.dict(sys.modules, webview=webview),
            patch.object(hidden_window, "CLOSE_SECONDS", 0.1),
            self.assertRaisesRegex(RuntimeError, "did not answer the script"),
            hidden_window.printable_window("http://127.0.0.1:1/", 0.1),
        ):
            self.fail("the book was never ready")
        self.assertLess(time.monotonic() - before, 4)
        window.run_js.assert_called_once()
        window.destroy.assert_called_once_with()

    def test_an_export_after_one_that_hung_gets_a_window_of_its_own(self):
        """T-336-F2: nothing of the attempt that was given up is asked again."""
        waiting, ready = (json.dumps({"value": {"state": state}}) for state in ("waiting", "ready"))
        stuck, fresh = MagicMock(), MagicMock()
        stuck.run_js.return_value = waiting
        fresh.run_js.return_value = ready
        create = MagicMock(side_effect=[stuck, fresh])
        with patch.dict(sys.modules, webview=SimpleNamespace(create_window=create)):
            with (
                self.assertRaisesRegex(RuntimeError, "not ready"),
                hidden_window.printable_window("http://127.0.0.1:1/", 0.1),
            ):
                self.fail("the book was never ready")
            stuck.destroy.assert_called_once_with()
            asked = stuck.run_js.call_count
            with hidden_window.printable_window("http://127.0.0.1:1/", 5) as window:
                self.assertIs(window, fresh)
        self.assertEqual((create.call_count, stuck.run_js.call_count), (2, asked))

    def test_paper_geometry_rejects_missing_non_finite_and_implausible_dimensions(self):
        invalid = (
            None,
            {"widthMm": "wide", "heightMm": 210},
            {"widthMm": float("nan"), "heightMm": 210},
            {"widthMm": 20, "heightMm": 210},
            {"widthMm": 148, "heightMm": 2000},
        )
        for geometry in invalid:
            with self.subTest(geometry=geometry):
                with self.assertRaisesRegex(RuntimeError, "paper dimensions"):
                    book_document.validate_paper_mm(geometry)

    def test_webview2_uses_the_rendered_books_dynamic_paper_size(self):
        settings = SimpleNamespace()
        environment = SimpleNamespace(CreatePrintSettings=lambda: settings)
        task = SimpleNamespace(IsCompleted=True, IsFaulted=False, Result=True)
        core = SimpleNamespace(
            Environment=environment,
            PrintToPdfAsync=lambda _target, configured: task,
        )
        window = SimpleNamespace(native=_WindowThread(core))

        with patch.object(webview2, "_delegate", lambda run: run):
            webview2._print(window, Path("unused.pdf"), 1, (148.0, 210.0))

        self.assertAlmostEqual(settings.PageWidth, 148.0 / 25.4)
        self.assertAlmostEqual(settings.PageHeight, 210.0 / 25.4)
        self.assertNotEqual((settings.PageWidth, settings.PageHeight), (6.0, 9.0))

    def test_book_pdf_render_target_selects_the_shared_book_document(self):
        captured = {}

        def render_pdf(url):
            captured["url"] = url
            return b"pdf"

        class Handler:
            server = SimpleNamespace(server_address=("127.0.0.1", 8010))

            def _read_json_body(self):
                return {"worldId": "world-1"}

            def world_from_body(self, session, payload):
                return SimpleNamespace(id=payload["worldId"])

            def send_pdf(self, data):
                captured["data"] = data

        app = SimpleNamespace(
            issue_render_token=lambda sub, _world: f"token-for-{sub}",
            release_render_token=lambda token: None,
            render_available=True,
            hosted=False,
            keep_signed_in=lambda handler: None,
            render_pdf=render_pdf,
        )
        request = Request("/api/book.pdf", session=SimpleNamespace(sub="author"))

        book_pdf(Handler(), request, app)

        self.assertIn("world=world-1", captured["url"])
        self.assertIn("renderToken=token-for-author", captured["url"])
        self.assertIn("bookRender=1", captured["url"])
        self.assertEqual(captured["data"], b"pdf")


class RenderTokenTests(unittest.TestCase):
    """The render-token contract remains stable in src/quiltor/infrastructure/pdf/tokens.py."""

    def test_a_token_is_single_use(self):
        from quiltor.infrastructure.identity import InMemoryRenderTokenStore

        store = InMemoryRenderTokenStore()
        token = store.issue("user-1")
        self.assertEqual(store.redeem(token), "user-1")
        self.assertIsNone(store.redeem(token))

    def test_an_unknown_token_is_refused(self):
        from quiltor.infrastructure.identity import InMemoryRenderTokenStore

        self.assertIsNone(InMemoryRenderTokenStore().redeem("never-issued"))


if __name__ == "__main__":
    unittest.main()
