from __future__ import annotations

import tempfile
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

import _isolation  # noqa: F401

from quiltor.bootstrap import build_identity
from quiltor.bootstrap.web import build_web_application
from quiltor.infrastructure.persistence.sqlite import config
from tests.python.web_support import make_directories


class WebBootstrapFirstUseTests(unittest.TestCase):
    def test_default_build_does_not_install_assistant_and_core_writing_works(self):
        installation = MagicMock()
        with (
            tempfile.TemporaryDirectory() as temporary,
            patch(
                "quiltor.bootstrap.web.build_assistant_installation",
                return_value=installation,
            ),
        ):
            app = build_web_application(
                identity=build_identity(oidc_enabled=False, master_token="a" * 64),
                inference=MagicMock(),
                app_directories=make_directories(Path(temporary), "data"),
            )
            try:
                self.assertEqual(installation.mock_calls, [])
                app.prepare()
                created = app.application.worlds.create("First project", "", config.LOCAL_OWNER)
                opened = app.application.worlds.open(created["id"], config.LOCAL_OWNER)
                current = app.application.documents.load(
                    "manuscript", opened.paths.documents.database
                )
                self.assertEqual(
                    app.application.documents.save(
                        "manuscript",
                        current.state,
                        current.revision,
                        opened.paths.documents,
                    ),
                    1,
                )
            finally:
                app.close()

    def test_the_sidecar_start_asks_the_installation_for_a_runtime_update(self):
        installation = MagicMock()
        with (
            tempfile.TemporaryDirectory() as temporary,
            patch(
                "quiltor.bootstrap.web.build_assistant_installation",
                return_value=installation,
            ),
            patch("quiltor.bootstrap.application.LocalInferenceEngine") as engine,
        ):
            app = build_web_application(
                identity=build_identity(oidc_enabled=False, master_token="a" * 64),
                app_directories=make_directories(Path(temporary), "data"),
            )
            app.close()
        self.assertIs(engine.call_args.args[3], installation.update_runtime)


if __name__ == "__main__":
    unittest.main()
