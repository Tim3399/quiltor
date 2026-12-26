"""F-268-19: the operator variables of T-268 reach their container on the compose path.

docker-compose.yml passes each variable to a service one by one, so a variable that is
read in the code but missing there cannot be set by anyone who deploys with this file.
Read as text: the file is the contract, and no container needs to run for it.
"""

import os
import re
import subprocess
import sys
import unittest
from pathlib import Path

import _isolation  # noqa: F401

REPO_ROOT = Path(__file__).resolve().parents[2]
COMPOSE = REPO_ROOT / "docker-compose.yml"
ENV_EXAMPLE = REPO_ROOT / ".env.example"

APP_VARIABLES = (
    "QUILTOR_TRUSTED_PROXIES",
    "QUILTOR_MAX_WORLDS_PER_ACCOUNT",
    "QUILTOR_MAX_WORLD_BYTES_PER_ACCOUNT",
    "QUILTOR_GRAMMAR_MAX_CONCURRENT",
    "QUILTOR_GRAMMAR_MAX_PER_MINUTE",
    "QUILTOR_MAX_HANDLER_THREADS",
    "QUILTOR_MAX_PREVIEWS_PER_ACCOUNT",
    "QUILTOR_MAX_PDF_RENDERS",
    "QUILTOR_MIN_FREE_BYTES",
    # T-584: limits, blocks and prices of the server engine.
    "QUILTOR_ASSISTANT_LIMITS_FILE",
)
BACKUP_VARIABLES = (
    "QUILTOR_BACKUP_OIDC_ALLOWED_CLIENTS",
    "QUILTOR_BACKUP_DEFAULT_LIMIT_BYTES",
    "QUILTOR_BACKUP_HEADER_DEADLINE_SECONDS",
    "QUILTOR_BACKUP_BODY_BASE_DEADLINE_SECONDS",
    "QUILTOR_BACKUP_BODY_MIN_RATE_BYTES_PER_SECOND",
    "QUILTOR_BACKUP_MAX_CONCURRENT_UPLOADS",
)
# Without one of these the backup server refuses to start.
REQUIRED_BACKUP_VARIABLES = (
    "QUILTOR_BACKUP_OIDC_ISSUER",
    "QUILTOR_BACKUP_OIDC_CLIENT_ID",
    "QUILTOR_BACKUP_OIDC_CLIENT_SECRET",
    "QUILTOR_BACKUP_PUBLIC_URL",
)

# What an operator reads. Contributor, desktop release and design documents are left out.
OPERATOR_DOCS = (
    *sorted((REPO_ROOT / "docs/betrieb").glob("*.md")),
    *sorted((REPO_ROOT / "docs/operations").glob("*.md")),
    *(
        REPO_ROOT / name
        for name in (
            "docs/assistent.md",
            "docs/assistant.md",
            "docs/schreibwerkzeuge.md",
            "docs/writing-tools.md",
            "distribution/web/self-hosted/README.md",
            "services/backup-server/README.md",
        )
    ),
)
# Documented, but no setting of the compose deployment.
NOT_FOR_COMPOSE = {
    # The images set them; another value would point past the mounted volume or the port.
    "QUILTOR_HOST",
    "QUILTOR_DATA_DIR",
    "QUILTOR_HOME",
    "QUILTOR_BACKUP_ROOT",
    # Only without OIDC, which compose requires.
    "QUILTOR_MASTER_TOKEN",
    # Set where a person writes with Quiltor, not on the server.
    "QUILTOR_BACKUP_URL",
    # A runtime of the user's own on their machine.
    "QUILTOR_AI_BINARY",
    "QUILTOR_AI_MODEL",
    # The desktop app and its release.
    "QUILTOR_PDF_RENDERER",
    "QUILTOR_WINDOW_STORAGE",
    "QUILTOR_SIGN_IDENTITY",
    "QUILTOR_NOTARY_PROFILE",
    # The development launcher.
    "QUILTOR_API_PORT",
    "QUILTOR_DEV_PORT",
}


def documented_variables() -> set[str]:
    names: set[str] = set()
    for path in OPERATOR_DOCS:
        # A family such as QUILTOR_OIDC_* names no variable.
        names.update(
            re.findall(r"\bQUILTOR_[A-Z0-9_]*[A-Z0-9]\b", path.read_text(encoding="utf-8"))
        )
    return names


def service_block(name: str) -> str:
    """The lines of one service under `services:`, up to the next service or top-level key."""
    text = COMPOSE.read_text(encoding="utf-8")
    match = re.search(rf"^  {re.escape(name)}:\n(.*?)(?=^  [a-z][\w-]*:\n|^\S)", text, re.M | re.S)
    if match is None:
        raise AssertionError(f"docker-compose.yml has no service {name!r}")
    return match.group(1)


def environment(name: str) -> dict[str, str]:
    block = service_block(name)
    section = re.search(r"^    environment:\n((?:^      .*\n|^\s*\n)*)", block, re.M)
    if section is None:
        return {}
    return dict(re.findall(r"^      ([A-Z][A-Z0-9_]*): (.*)$", section.group(1), re.M))


class ComposePassesTheOperatorVariables(unittest.TestCase):
    def test_the_app_container_receives_each_of_its_variables(self):
        passed = environment("quiltor")
        for variable in APP_VARIABLES:
            with self.subTest(variable=variable):
                self.assertIn(variable, passed)
                self.assertIn(f"${{{variable}", passed[variable])

    def test_the_backup_container_receives_each_of_its_variables(self):
        passed = environment("backup")
        for variable in BACKUP_VARIABLES:
            with self.subTest(variable=variable):
                self.assertIn(variable, passed)
                self.assertIn(f"${{{variable}", passed[variable])

    def test_allowed_clients_follow_the_backup_client_and_are_never_empty(self):
        """An operator with their own QUILTOR_BACKUP_CLIENT_ID must not get 401 on every
        backup, and an empty list would let no client in at all."""
        value = environment("backup")["QUILTOR_BACKUP_OIDC_ALLOWED_CLIENTS"]
        self.assertEqual(
            value,
            "${QUILTOR_BACKUP_OIDC_ALLOWED_CLIENTS:-${QUILTOR_BACKUP_CLIENT_ID:-quiltor-desktop}}",
        )

    def test_env_example_names_every_variable(self):
        text = ENV_EXAMPLE.read_text(encoding="utf-8")
        for variable in (*APP_VARIABLES, *BACKUP_VARIABLES, "QUILTOR_BACKUP_CLIENT_ID"):
            with self.subTest(variable=variable):
                self.assertIn(variable, text)


class DocumentedVariables(unittest.TestCase):
    """T-285 (F-268-27, F-269-16): what the operator docs name can be set in .env."""

    def test_compose_hands_each_documented_variable_on(self):
        text = COMPOSE.read_text(encoding="utf-8")
        # Two lines are commented out on purpose; their comment says when to uncomment them.
        handed_on = set(re.findall(r"^      (?:# )?QUILTOR_\w+: .*?\$\{(QUILTOR_\w+)", text, re.M))
        # A port, a build argument, or the default of another variable.
        handed_on |= set(re.findall(r"\$\{(QUILTOR_(?:\w*PORT|VERSION|BACKUP_CLIENT_ID))\b", text))
        missing = documented_variables() - NOT_FOR_COMPOSE - handed_on
        self.assertEqual(sorted(missing), [], "documented, but docker-compose.yml drops them")

    def test_env_example_names_each_documented_variable(self):
        listed = set(
            re.findall(r"^(?:# )?(QUILTOR_\w+)=", ENV_EXAMPLE.read_text(encoding="utf-8"), re.M)
        )
        missing = documented_variables() - NOT_FOR_COMPOSE - listed
        self.assertEqual(sorted(missing), [], "documented, but not in .env.example")

    def test_compose_hands_on_each_variable_of_env_example(self):
        compose = COMPOSE.read_text(encoding="utf-8")
        listed = re.findall(
            r"^(?:# )?(QUILTOR_\w+)=", ENV_EXAMPLE.read_text(encoding="utf-8"), re.M
        )
        missing = [name for name in listed if f"${{{name}" not in compose]
        self.assertEqual(missing, [], "in .env.example, but without effect in compose")

    def test_the_exceptions_are_still_documented(self):
        self.assertEqual(sorted(NOT_FOR_COMPOSE - documented_variables()), [])


class TheAppStartsWithoutTheBackupVariables(unittest.TestCase):
    """T-617: compose fills in `${NAME:?...}` for every service, whatever its profile."""

    def test_no_backup_variable_is_required_by_compose(self):
        required = re.findall(r"\$\{(\w+):?\?", COMPOSE.read_text(encoding="utf-8"))
        self.assertIn("QUILTOR_OIDC_ISSUER", required)
        self.assertEqual([name for name in required if name.startswith("QUILTOR_BACKUP_")], [])

    def test_the_backup_server_names_each_missing_variable_and_does_not_start(self):
        """With the profile on and the variables empty, as compose now passes them."""
        passed = environment("backup")
        for variable in REQUIRED_BACKUP_VARIABLES:
            self.assertEqual(passed[variable], f"${{{variable}:-}}")
        result = subprocess.run(
            [sys.executable, str(REPO_ROOT / "services/backup-server/server.py"), "--port", "0"],
            env={**os.environ, **dict.fromkeys(REQUIRED_BACKUP_VARIABLES, "")},
            capture_output=True,
            text=True,
            timeout=60,
        )
        self.assertEqual(result.returncode, 1, result.stderr)
        for variable in REQUIRED_BACKUP_VARIABLES:
            with self.subTest(variable=variable):
                self.assertIn(variable, result.stderr)


class PdfShellSandbox(unittest.TestCase):
    def test_the_app_container_runs_with_the_chromium_seccomp_profile(self):
        """The PDF shell keeps Chromium's own sandbox (S269-103): Docker's default seccomp
        profile refuses the user namespace it needs."""
        block = service_block("quiltor")
        self.assertRegex(
            block,
            r"(?m)^    security_opt:\n(?:^      #.*\n)*^      - seccomp=\./distribution/containers/seccomp-chromium\.json$",
        )
        self.assertTrue((REPO_ROOT / "distribution/containers/seccomp-chromium.json").is_file())


if __name__ == "__main__":
    unittest.main()
