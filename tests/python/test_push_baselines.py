"""The push of new baseline pictures to a branch that moved meanwhile (T-543)."""

from __future__ import annotations

import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

import _isolation  # noqa: F401

from tests.python.git_bash import find_bash

ROOT = Path(__file__).resolve().parents[2]
WORKFLOW = ".github/workflows/visual-baselines-bootstrap.yml"
SNAPSHOTS = "tests/e2e/visual-baseline.spec.ts-snapshots"
PICTURE = f"{SNAPSHOTS}/light-linux.png"
CLIENT = "packages/client/src/main.ts"


class PushBaselinesTests(unittest.TestCase):
    """`run` is the checkout of the workflow, `author` the one that pushes during the run."""

    def setUp(self) -> None:
        bash = find_bash()
        if bash is None:
            self.skipTest("needs bash (Git Bash on Windows)")
        self.bash = bash
        directory = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name).resolve()
        self.environment = {
            **{key: value for key, value in os.environ.items() if not key.startswith("GIT_")},
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": os.devnull,
            **{
                f"GIT_{who}_{what}": value
                for who in ("AUTHOR", "COMMITTER")
                for what, value in (("NAME", "t"), ("EMAIL", "t@example.invalid"))
            },
        }
        remote = (self.root / "remote.git").as_uri()
        self.git(self.root, "init", "-q", "--bare", "remote.git")
        self.git(self.root, "init", "-q", "-b", "task/x", "author")
        self.author = self.root / "author"
        self.git(self.author, "remote", "add", "origin", remote)
        (self.author / WORKFLOW).parent.mkdir(parents=True)
        shutil.copyfile(ROOT / WORKFLOW, self.author / WORKFLOW)
        self.push({CLIENT: "one", "docs/a.md": "one"})
        # As actions/checkout does: one commit deep.
        self.git(self.root, "clone", "-q", "--depth=1", "--branch=task/x", remote, "run")
        self.run_ = self.root / "run"
        self.write(self.run_, {PICTURE: "picture"})
        self.git(self.run_, "add", SNAPSHOTS)
        self.git(self.run_, "commit", "-q", "-m", "test(e2e): generate baselines")

    def git(self, cwd: Path, *args: str) -> str:
        return subprocess.run(
            ["git", *args],
            cwd=cwd,
            env=self.environment,
            check=True,
            capture_output=True,
            text=True,
            encoding="utf-8",
        ).stdout.strip()

    def write(self, repo: Path, files: dict[str, str]) -> None:
        for name, text in files.items():
            path = repo / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text, encoding="utf-8", newline="\n")

    def push(self, files: dict[str, str], *options: str) -> str:
        self.write(self.author, files)
        self.git(self.author, "add", "-A")
        self.git(self.author, "commit", "-q", "-m", "change")
        self.git(self.author, "push", "-q", *options, "origin", "task/x")
        return self.git(self.author, "rev-parse", "HEAD")

    def script(self) -> tuple[int, str]:
        done = subprocess.run(
            [self.bash, (ROOT / "tools/ci/push-baselines.sh").as_posix(), "task/x", WORKFLOW],
            cwd=self.run_,
            env=self.environment,
            check=False,
            capture_output=True,
            text=True,
            encoding="utf-8",
        )
        return done.returncode, done.stdout + done.stderr

    def branch(self, what: str = "") -> str:
        return self.git(self.root / "remote.git", "rev-parse", f"task/x{what}")

    def changed(self) -> list[str]:
        return self.git(
            self.root / "remote.git", "diff", "--name-only", "task/x^", "task/x"
        ).splitlines()

    def test_an_unmoved_branch_gets_the_commit_itself(self) -> None:
        self.assertEqual(self.script()[0], 0)
        self.assertEqual(self.branch(), self.git(self.run_, "rev-parse", "HEAD"))

    def test_the_pictures_go_on_top_of_a_push_that_changed_no_input(self) -> None:
        self.push({"docs/a.md": "two"})
        # Another system's pictures, as this workflow pushes them: no input either.
        head = self.push({f"{SNAPSHOTS}/light-win32.png": "other"})
        code, output = self.script()
        self.assertEqual(code, 0, output)
        self.assertEqual(self.branch("^"), head)
        self.assertEqual(self.changed(), [PICTURE])
        message = self.git(self.root / "remote.git", "log", "-1", "--format=%s", "task/x")
        self.assertEqual(message, "test(e2e): generate baselines")

    def test_a_push_that_changed_an_input_keeps_its_head(self) -> None:
        self.push({CLIENT: "two"})
        head = self.push({"docs/a.md": "two"})
        code, output = self.script()
        self.assertEqual(code, 0, output)
        self.assertIn("::notice::", output)
        # A push of commits that were known already has no run that could make them.
        self.assertIn("dispatch this workflow", output)
        self.assertEqual(self.branch(), head)

    def test_a_branch_that_already_has_the_pictures_gets_no_commit(self) -> None:
        head = self.push({PICTURE: "picture"})
        code, output = self.script()
        self.assertEqual(code, 0, output)
        self.assertEqual(self.branch(), head)

    def test_another_version_of_a_picture_is_never_replaced(self) -> None:
        head = self.push({PICTURE: "by hand"})
        code, output = self.script()
        self.assertEqual(code, 1, output)
        self.assertIn("another " + PICTURE, output)
        self.assertEqual(self.branch(), head)

    def test_a_rewritten_branch_is_left_alone_and_the_job_is_red(self) -> None:
        self.git(self.author, "commit", "-q", "--amend", "-m", "rewritten")
        head = self.push({"docs/a.md": "two"}, "--force")
        code, output = self.script()
        self.assertEqual(code, 1, output)
        self.assertIn("was rewritten", output)
        self.assertEqual(self.branch(), head)

    def test_it_gives_up_after_three_tries_without_force(self) -> None:
        # The remote refuses every push of the run, and the branch moves each time.
        hook = self.root / "remote.git/hooks/pre-receive"
        self.write(
            self.root,
            {
                "remote.git/hooks/pre-receive": "#!/bin/sh\n"
                "unset GIT_QUARANTINE_PATH GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES\n"
                "echo try >> tries\n"
                "head=$(git rev-parse task/x)\n"
                'next=$(git commit-tree "$head^{tree}" -p "$head" -m moved)\n'
                'git update-ref refs/heads/task/x "$next"\n'
                "exit 1\n"
            },
        )
        hook.chmod(0o755)
        code, output = self.script()
        self.assertEqual(code, 1, output)
        self.assertIn("moved three times", output)
        self.assertEqual((self.root / "remote.git/tries").read_text().split(), ["try"] * 3)
        self.assertEqual(self.changed(), [])

    def test_a_refusal_on_an_unmoved_branch_is_not_tried_again(self) -> None:
        self.write(
            self.root, {"remote.git/hooks/pre-receive": "#!/bin/sh\necho try >> tries\nexit 1\n"}
        )
        (self.root / "remote.git/hooks/pre-receive").chmod(0o755)
        code, output = self.script()
        self.assertEqual(code, 1, output)
        self.assertIn("has not moved", output)
        self.assertEqual((self.root / "remote.git/tries").read_text().split(), ["try"])


if __name__ == "__main__":
    unittest.main()
