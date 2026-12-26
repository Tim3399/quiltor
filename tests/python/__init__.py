"""Python-suite bootstrap for the repository's ``src`` layout.

Loaded only when a module is named as ``tests.python.…``, not by ``unittest discover``.
"""

import sys
from pathlib import Path

# The second folder is for `_isolation`, which every test module imports by that name.
for folder in (Path(__file__).resolve().parents[2] / "src", Path(__file__).resolve().parent):
    if str(folder) not in sys.path:
        sys.path.insert(0, str(folder))
