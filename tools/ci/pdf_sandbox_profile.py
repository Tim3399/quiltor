#!/usr/bin/env python3
"""Prove the AppArmor profile of the installation guide on a real Ubuntu 24.04 (T-303).

The guide offers operators a profile that lets the PDF export's Chromium, and nothing else, make
the user namespaces its sandbox needs. This takes the text from the guide word for word, with
only the account's name put in, and exports a page with the product's own renderer:

1. without the profile the export must end in `sandbox_unavailable`, or the machine restricts
   nothing and step 2 would prove nothing;
2. with the profile, and nothing else changed, it must return a PDF.

It writes to /etc/apparmor.d with sudo, so it runs on a throw-away CI runner only.
"""

from __future__ import annotations

import getpass
import os
import re
import subprocess
import sys
from collections.abc import Callable
from pathlib import Path

from quiltor import resources
from quiltor.application.errors import PdfRendererError
from quiltor.infrastructure.pdf import server_renderer
from quiltor.infrastructure.pdf.node_chromium import SANDBOX_ENV

ROOT = Path(__file__).resolve().parents[2]
GUIDES = ("docs/operations/installation.md", "docs/betrieb/installation.md")
USER = "<service-user>"
INSTALLED = "/etc/apparmor.d/quiltor-chromium"
RESTRICTION = Path("/proc/sys/kernel/apparmor_restrict_unprivileged_userns")
PAGE = (
    "data:text/html,<main class='print-document' data-book-ready='true'>"
    "<div class='pagedjs_page'>Quiltor</div></main>"
)


class ProfileError(Exception):
    pass


def documented_profile(guide: str) -> str:
    """The profile as an operator copies it: the guide's one block that names it."""

    blocks = re.findall(r"^( *)```text\n(.*?)^\1```$", guide, re.MULTILINE | re.DOTALL)
    found = [(indent, body) for indent, body in blocks if "profile quiltor-chromium " in body]
    if len(found) != 1:
        raise ProfileError(f"the guide holds {len(found)} quiltor-chromium profiles, not one")
    indent, body = found[0]
    return "".join(line.removeprefix(indent) for line in body.splitlines(keepends=True))


def for_user(profile: str, user: str) -> str:
    if profile.count(USER) != 1:
        raise ProfileError(f"the profile must name {USER} once")
    return profile.replace(USER, user)


def outcome(render: Callable[[str], bytes]) -> str:
    """`pdf`, or the category the product reports for the failed export."""

    try:
        return "pdf" if render(PAGE).startswith(b"%PDF-") else "no PDF"
    except PdfRendererError as error:
        return error.category


def prove(render: Callable[[str], bytes], load: Callable[[], None]) -> None:
    without = outcome(render)
    print(f"export without the profile: {without}")
    if without != "sandbox_unavailable":
        raise ProfileError("without the profile the export must end in sandbox_unavailable")
    load()
    with_profile = outcome(render)
    print(f"export with the profile: {with_profile}")
    if with_profile != "pdf":
        raise ProfileError("with the documented profile the export must return a PDF")


def main() -> int:
    if os.environ.get("GITHUB_ACTIONS") != "true":
        print("error: this changes the machine's AppArmor profiles; CI only", file=sys.stderr)
        return 2
    try:
        if os.environ.get(SANDBOX_ENV):
            raise ProfileError(f"{SANDBOX_ENV} must not be set")
        if RESTRICTION.read_text(encoding="ascii").strip() != "1":
            raise ProfileError(f"{RESTRICTION} is not 1; this machine restricts nothing")
        profiles = {
            documented_profile((ROOT / guide).read_text(encoding="utf-8")) for guide in GUIDES
        }
        if len(profiles) != 1:
            raise ProfileError("the two languages of the guide show different profiles")
        text = for_user(profiles.pop(), getpass.getuser())
        print(text)

        def load() -> None:
            subprocess.run(
                ["sudo", "tee", INSTALLED],
                input=text.encode(),
                stdout=subprocess.DEVNULL,
                check=True,
            )
            subprocess.run(["sudo", "apparmor_parser", "-r", INSTALLED], check=True)

        script = resources.sidecar_asset("pdf/render-book-pdf.mjs")
        prove(server_renderer(script, ROOT), load)
    except ProfileError as error:
        print(f"::error::{error}")
        return 1
    print("The documented profile gives the PDF export its sandbox.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
