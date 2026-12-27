"""The CI proof of the documented AppArmor profile (T-303), without the runner it needs."""

import importlib.util
import unittest
from pathlib import Path

import _isolation  # noqa: F401

from quiltor.application.errors import PdfRendererError

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location(
    "pdf_sandbox_profile_under_test", ROOT / "tools/ci/pdf_sandbox_profile.py"
)
assert SPEC is not None and SPEC.loader is not None
proof = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(proof)


class DocumentedProfileTests(unittest.TestCase):
    def test_both_languages_show_the_same_profile_and_it_is_taken_whole(self):
        english, german = (
            proof.documented_profile((ROOT / guide).read_text(encoding="utf-8"))
            for guide in proof.GUIDES
        )
        self.assertEqual(english, german)
        self.assertTrue(english.startswith("abi <abi/4.0>,\n"))
        self.assertTrue(english.endswith("\n}\n"))
        self.assertIn("\n  userns,\n", english)
        self.assertIn(" /home/<name>/.cache/ms-playwright/", proof.for_user(english, "<name>"))

    def test_a_guide_without_the_profile_is_refused(self):
        with self.assertRaisesRegex(proof.ProfileError, "holds 0"):
            proof.documented_profile("```text\nprofile other {}\n```\n")


class ProofTests(unittest.TestCase):
    def prove(self, before, after):
        """Run the proof with an export that ends in `before`, and in `after` once loaded."""
        loaded = []

        def render(_url):
            result = after if loaded else before
            if isinstance(result, bytes):
                return result
            raise PdfRendererError(result)

        proof.prove(render, lambda: loaded.append(True))
        return loaded

    def test_only_the_profile_may_turn_the_refusal_into_a_pdf(self):
        self.assertEqual(self.prove("sandbox_unavailable", b"%PDF-1.7"), [True])

    def test_everything_else_is_red(self):
        for name, before, after, error in (
            ("the machine restricts nothing", b"%PDF-1.7", b"%PDF-1.7", "without the profile"),
            ("another failure first", "browser_launch_failed", b"%PDF-1.7", "without the profile"),
            ("the profile does not help", "sandbox_unavailable", "sandbox_unavailable", "with the"),
            ("no PDF comes back", "sandbox_unavailable", b"", "with the documented"),
        ):
            with self.subTest(name=name), self.assertRaisesRegex(proof.ProfileError, error):
                self.prove(before, after)


if __name__ == "__main__":
    unittest.main()
