"""F-268-19: the operator variables of T-268 reach their container on the compose path.

docker-compose.yml passes each variable to a service one by one, so a variable that is
read in the code but missing there cannot be set by anyone who deploys with this file.
Read as text: the file is the contract, and no container needs to run for it.
"""

import os
import re
import subprocess
import sys
import tempfile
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

# Without one of these the app refuses to start in this deployment.
REQUIRED_APP_VARIABLES = (
    "QUILTOR_OIDC_ISSUER",
    "QUILTOR_OIDC_CLIENT_ID",
    "QUILTOR_OIDC_CLIENT_SECRET",
    "QUILTOR_PUBLIC_URL",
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


# Read in the code, but nothing an operator sets.
NOT_FOR_OPERATORS = {
    # Development and tests.
    "QUILTOR_AI_DEBUG",
    "QUILTOR_OIDC_ALLOW_INSECURE_LOOPBACK",
    "QUILTOR_BACKUP_OIDC_ALLOW_INSECURE_LOOPBACK",
    "QUILTOR_TEST_HOOKS",
    # The gold-set runner (T-289); a hosted server does not start with them.
    "QUILTOR_EVAL",
    "QUILTOR_EVAL_SAMPLING",
    # The user's own machine.
    "QUILTOR_AI_RUNTIME",
    "QUILTOR_BACKUP_TOKEN",
    "QUILTOR_CREDENTIAL_BACKEND",
    # Set by the build, a host or for a process of its own.
    "QUILTOR_BUILD_PROFILE",
    "QUILTOR_OIDC_REQUIRED",
    "QUILTOR_RENDER_DEADLINE_MS",
    "QUILTOR_RENDER_URL",
    "QUILTOR_RUNTIME_HOST",
    "QUILTOR_SIDECAR_KEY",
}
# Commented out in the compose file on purpose; the comment there says when to uncomment them.
COMMENTED_OUT = {"QUILTOR_AI_URL", "QUILTOR_AI_MODEL_NAME"}
# A published port, a build argument, the default of another variable: no key of a service.
USED_ELSEWHERE = {
    "QUILTOR_PORT",
    "QUILTOR_BACKUP_PORT",
    "QUILTOR_VERSION",
    "QUILTOR_BACKUP_CLIENT_ID",
}


def variables_in_the_code() -> set[str]:
    names: set[str] = set()
    for folder in ("src", "services", "apps"):
        for path in (REPO_ROOT / folder).rglob("*.py"):
            names.update(
                re.findall(
                    r"[\"'](QUILTOR_[A-Z0-9_]*[A-Z0-9])[\"']", path.read_text(encoding="utf-8")
                )
            )
    return names


def listed_in_env_example() -> set[str]:
    text = ENV_EXAMPLE.read_text(encoding="utf-8")
    return set(re.findall(r"^(?:# )?(QUILTOR_\w+)=", text, re.M))


def not_handed_on(names: set[str]) -> list[str]:
    """Those of `names` the service that reads them does not get under their own name."""
    text = COMPOSE.read_text(encoding="utf-8")
    active = re.sub(r"^\s*#.*$", "", text, flags=re.M)
    services = {service: environment(service) for service in ("quiltor", "backup")}
    missing = []
    for name in sorted(names):
        if name in COMMENTED_OUT:
            found = f"\n      # {name}: ${{{name}}}\n" in service_block("quiltor")
        elif name in USED_ELSEWHERE:
            found = f"${{{name}:-" in active
        else:
            service = "backup" if name.startswith("QUILTOR_BACKUP_") else "quiltor"
            found = re.match(rf"\$\{{{name}\b", services[service].get(name, "")) is not None
        if not found:
            missing.append(name)
    return missing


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
        missing = not_handed_on(documented_variables() - NOT_FOR_COMPOSE)
        self.assertEqual(missing, [], "documented, but the container does not get them")

    def test_env_example_names_each_documented_variable(self):
        missing = documented_variables() - NOT_FOR_COMPOSE - listed_in_env_example()
        self.assertEqual(sorted(missing), [], "documented, but not in .env.example")

    def test_compose_hands_on_each_variable_of_env_example(self):
        missing = not_handed_on(listed_in_env_example())
        self.assertEqual(missing, [], "in .env.example, but the container does not get them")

    def test_each_variable_the_code_reads_is_documented_or_left_out_on_purpose(self):
        missing = variables_in_the_code() - NOT_FOR_OPERATORS - documented_variables()
        self.assertEqual(sorted(missing), [], "read in the code, but in no operator document")
        self.assertEqual(sorted(NOT_FOR_OPERATORS - variables_in_the_code()), [])

    def test_the_exceptions_are_still_documented(self):
        self.assertEqual(sorted(NOT_FOR_COMPOSE - documented_variables()), [])


class EachServiceStartsWithoutTheVariablesOfTheOther(unittest.TestCase):
    """T-617, T-686: compose checks `${NAME:?...}` for every service, whatever its profile and
    whatever is started. So it checks nothing, and each server names what it misses."""

    def test_compose_requires_no_variable(self):
        # Without the comments: they name the form that is not used.
        text = re.sub(r"^\s*#.*$", "", COMPOSE.read_text(encoding="utf-8"), flags=re.M)
        self.assertEqual(re.findall(r"\$\{(\w+):?\?", text), [])

    def start_the_app(self, environment: dict[str, str]) -> subprocess.CompletedProcess[str]:
        """As the image starts it; the build of the application itself is cut off."""
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        kept = {k: v for k, v in os.environ.items() if not k.startswith("QUILTOR_")}
        return subprocess.run(
            [
                sys.executable,
                "-c",
                "from quiltor.bootstrap import web\n"
                "web.build_feature_availability = lambda: exit('the start went on')\n"
                "web.build_web_application()",
            ],
            env={
                **kept,
                "PYTHONPATH": str(REPO_ROOT / "src"),
                "QUILTOR_HOME": folder.name,
                "QUILTOR_DATA_DIR": folder.name,
                **environment,
            },
            capture_output=True,
            text=True,
            timeout=60,
        )

    def test_the_app_names_each_missing_variable_and_does_not_start(self):
        """With the variables empty, as compose passes them."""
        passed = environment("quiltor")
        self.assertEqual(passed["QUILTOR_OIDC_REQUIRED"], '"1"')
        for variable in REQUIRED_APP_VARIABLES:
            self.assertEqual(passed[variable], f"${{{variable}:-}}")
        empty = {"QUILTOR_OIDC_REQUIRED": "1", **dict.fromkeys(REQUIRED_APP_VARIABLES, "")}
        result = self.start_the_app(empty)
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertNotIn("the start went on", result.stderr)
        for variable in REQUIRED_APP_VARIABLES:
            with self.subTest(variable=variable):
                self.assertIn(variable, result.stderr)
        one = {**dict.fromkeys(empty, "1"), "QUILTOR_OIDC_CLIENT_SECRET": " "}
        said = self.start_the_app(one).stderr.splitlines()[-1]
        self.assertEqual(
            [name for name in REQUIRED_APP_VARIABLES if name in said],
            ["QUILTOR_OIDC_CLIENT_SECRET"],
        )

    def test_every_way_to_say_yes_requires_the_sign_in(self):
        for value in ("true", "yes", "ON", " 1 "):
            with self.subTest(value=value):
                said = self.start_the_app({"QUILTOR_OIDC_REQUIRED": value}).stderr
                self.assertNotIn("the start went on", said)
                self.assertIn("QUILTOR_OIDC_ISSUER", said.splitlines()[-1])

    def test_every_way_to_say_no_leaves_the_local_mode(self):
        for value in ("", " ", "0", "false", "No", "off"):
            with self.subTest(value=value):
                said = self.start_the_app({"QUILTOR_OIDC_REQUIRED": value}).stderr
                self.assertIn("the start went on", said)

    def test_a_value_that_is_neither_refuses_the_start_and_names_the_variable(self):
        """Even with a complete sign-in: a typing error must not wait for the day it is not."""
        complete = dict.fromkeys(REQUIRED_APP_VARIABLES, "1")
        result = self.start_the_app({"QUILTOR_OIDC_REQUIRED": "ture", **complete})
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertNotIn("the start went on", result.stderr)
        self.assertIn("QUILTOR_OIDC_REQUIRED", result.stderr.splitlines()[-1])

    def test_the_app_starts_with_all_of_them_and_elsewhere_without_any(self):
        complete = {name: "1" for name in ("QUILTOR_OIDC_REQUIRED", *REQUIRED_APP_VARIABLES)}
        for given in (complete, {}):
            with self.subTest(given=given):
                self.assertIn("the start went on", self.start_the_app(given).stderr)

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
