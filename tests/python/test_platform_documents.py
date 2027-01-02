"""What the atomic export keeps of the plain write it replaced (T-294, D-754, D-755).

Permission rules mean nothing to root: root may write a read-only file, another account's file
and into a closed folder. So every export whose answer depends on who writes runs in a child
process. Where the suite runs as root (the gate container) the child drops to a test account
(uid 41001, groups 41001 and 41003); the cases with a second account (uid 41002) or a group the
author is not in (41004) need root to set the scene and are skipped without it. As an ordinary
user the child is that user. The accounts are bare numbers; no user database is changed.

The child loads a copy of the adapter by its file, made readable for the test account.
"""

from __future__ import annotations

import errno
import json
import os
import shutil
import stat
import struct
import subprocess
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

import _isolation

from quiltor.infrastructure.platform.adapters import documents, no_follow
from quiltor.infrastructure.platform.adapters.documents import write_atomically

AUTHOR, AUTHOR_GROUP = 41001, 41001
TEAM = 41003  # a group the author belongs to
STRANGERS = 41004  # a group the author is not in
OTHER, OTHER_GROUP = 41002, 41002  # a second account

IS_ROOT = getattr(os, "geteuid", lambda: 1)() == 0
NEEDS_ROOT = "needs root to give files to a second account or group; the gate container runs it so"
NAMES_OWNERS = hasattr(os, "geteuid")

# The child answers as the bridge does: an OSError, TypeError or ValueError is
# file.write_failed, anything else native_bridge.internal_error.
_CHILD = """
import importlib.util, json, os, sys
from pathlib import Path
sys.path.insert(0, os.path.dirname(sys.argv[1]))
spec = importlib.util.spec_from_file_location("documents_under_test", sys.argv[1])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
opened = []
real_open = os.open
def recording_open(path, *args, **kwargs):
    opened.append(os.path.basename(os.fspath(path)))
    return real_open(path, *args, **kwargs)
os.open = recording_open
os.umask(0o022)
write = module.write_atomically if sys.argv[4] == "new" else Path.write_bytes
try:
    write(Path(sys.argv[2]), sys.argv[3].encode())
    outcome = "saved"
except (OSError, TypeError, ValueError) as error:
    outcome = "write_failed"
except BaseException as error:
    outcome = "internal:" + type(error).__name__
print(json.dumps({"outcome": outcome, "opened": opened}))
"""


def write_as_owner(target: Path, payload: bytes) -> None:
    """The export in this process, which takes the account that owns the scene for its own:
    where the suite runs as root, root has given the scene to the author."""
    owner = AUTHOR if IS_ROOT else getattr(os, "geteuid", lambda: None)()
    with patch.object(documents, "_this_account", return_value=owner):
        write_atomically(target, payload)


class AtomicWriteTests(unittest.TestCase):
    def setUp(self):
        self.directory = TemporaryDirectory()
        self.addCleanup(self._clean_up)
        # Resolved: the export resolves folders, and the temp folder may lie behind a link.
        self.base = Path(self.directory.name).resolve()
        self.base.chmod(0o755)
        if IS_ROOT:
            # The run's own temp folder is closed (T-571); the author has to pass through it.
            for folder in (self.base.parent, Path(os.environ[_isolation.ROOT_VARIABLE])):
                folder.chmod(folder.stat().st_mode | 0o011)
        self.adapter = self.base / "documents_under_test.py"
        shutil.copyfile(documents.__file__, self.adapter)
        self.adapter.chmod(0o644)
        # The one module it imports, where the author's process finds it without the checkout.
        folder = self.base
        for part in no_follow.__name__.split(".")[:-1]:
            folder /= part
            folder.mkdir()
            folder.chmod(0o755)
        shutil.copyfile(no_follow.__file__, folder / "no_follow.py")
        (folder / "no_follow.py").chmod(0o644)
        self.home = self._folder("home")

    def _clean_up(self):
        # Root set the scene; a closed folder of the author would stop the cleanup otherwise.
        for root, folders, _ in os.walk(self.base):
            for name in folders:
                path = os.path.join(root, name)
                if not os.path.islink(path):
                    os.chmod(path, 0o755)
        self.directory.cleanup()

    # -- scene

    def _own(self, path: Path, uid: int = AUTHOR, gid: int = AUTHOR_GROUP) -> None:
        lchown = getattr(os, "lchown", None)  # POSIX only, as root is
        if IS_ROOT and lchown is not None:
            lchown(path, uid, gid)

    def _folder(self, name: str, mode: int = 0o755, uid: int = AUTHOR, gid: int = AUTHOR_GROUP):
        folder = self.base / name
        folder.mkdir()
        self._own(folder, uid, gid)
        folder.chmod(mode)
        return folder

    def _file(self, path: Path, content: bytes, mode: int = 0o644, uid=AUTHOR, gid=AUTHOR_GROUP):
        path.write_bytes(content)
        self._own(path, uid, gid)
        path.chmod(mode)
        return path

    def _link(self, path: Path, points_to: str, uid: int = AUTHOR) -> Path:
        try:
            os.symlink(points_to, path)
        except (OSError, NotImplementedError) as error:
            self.skipTest(f"this system makes no link here: {error}")
        self._own(path, uid, uid)
        return path

    # -- the export, as the author

    def _export(self, target: Path, payload: bytes = b"NEW EXPORT", writer: str = "new") -> dict:
        """``writer`` "old" is the plain write the export replaced, ``Path.write_bytes``."""
        command = [sys.executable, "-I", "-B", "-c", _CHILD, str(self.adapter), str(target)]
        command += [payload.decode(), writer]
        options: dict = {}
        if IS_ROOT:
            options = {"user": AUTHOR, "group": AUTHOR_GROUP, "extra_groups": [TEAM]}
        done = subprocess.run(command, capture_output=True, text=True, timeout=60, **options)
        self.assertEqual(done.returncode, 0, done.stderr)
        return json.loads(done.stdout)

    def assertRefusedBeforeATemporaryFile(self, answer: dict) -> None:
        self.assertEqual(answer["outcome"], "write_failed")
        self.assertFalse([name for name in answer["opened"] if name.startswith(".qt-")], answer)

    def _listing(self, folder: Path) -> list[str]:
        return sorted(os.listdir(folder))

    # -- D-755 (a): links

    @unittest.skipUnless(NAMES_OWNERS, "links are followed only where the system names owners")
    def test_an_own_link_stays_and_the_file_it_points_to_is_replaced(self):
        real = self._folder("real")
        self._file(real / "Buch.pdf", b"previous", 0o640)
        chosen = self._link(self.home / "Buch.pdf", "../real/Buch.pdf")

        answer = self._export(chosen)

        self.assertEqual(answer["outcome"], "saved")
        self.assertEqual(os.readlink(chosen), "../real/Buch.pdf")
        self.assertEqual((real / "Buch.pdf").read_bytes(), b"NEW EXPORT")
        self.assertEqual(stat.S_IMODE((real / "Buch.pdf").stat().st_mode), 0o640)
        self.assertEqual(self._listing(real), ["Buch.pdf"])
        self.assertEqual(self._listing(self.home), ["Buch.pdf"])

    @unittest.skipUnless(NAMES_OWNERS, "links are followed only where the system names owners")
    def test_a_chain_of_own_links_is_followed_to_its_file(self):
        real = self._folder("real")
        self._file(real / "Buch.pdf", b"previous")
        self._link(self.home / "middle.pdf", str(real / "Buch.pdf"))
        chosen = self._link(self.home / "Buch.pdf", "middle.pdf")

        self.assertEqual(self._export(chosen)["outcome"], "saved")
        self.assertEqual((real / "Buch.pdf").read_bytes(), b"NEW EXPORT")
        self.assertTrue(chosen.is_symlink())
        self.assertTrue((self.home / "middle.pdf").is_symlink())

    @unittest.skipUnless(NAMES_OWNERS, "links are followed only where the system names owners")
    def test_as_many_own_links_as_the_system_follows_are_followed(self):
        self._file(self.home / "real.pdf", b"previous")
        name = "real.pdf"
        for number in range(1, 42):
            self._link(self.home / f"{number}.pdf", name)
            name = f"{number}.pdf"

        with self.assertRaises(OSError) as loop:
            write_as_owner(self.home / "41.pdf", b"one too many")
        self.assertEqual(loop.exception.errno, errno.ELOOP)
        write_as_owner(self.home / "40.pdf", b"NEW EXPORT")
        self.assertEqual((self.home / "real.pdf").read_bytes(), b"NEW EXPORT")

    @unittest.skipUnless(
        NAMES_OWNERS and hasattr(os, "O_PATH"), "this system holds no descriptor of a link"
    )
    def test_the_target_is_read_from_the_link_whose_owner_was_checked(self):
        """The swap another account can make between two looks at one name, forced: a second
        link takes the name just before the target is read."""
        folder = self._folder("open", 0o777)
        real = self._file(self.home / "real.pdf", b"previous")
        private = self._file(self.home / "private.key", b"private", 0o600)
        chosen = self._link(folder / "Buch.pdf", str(real))
        other = self._link(folder / ".other", str(private))
        read = os.readlink

        def swapped(*args, **kwargs):
            if os.path.lexists(other):
                os.rename(other, chosen)
            return read(*args, **kwargs)

        with patch.object(documents.os, "readlink", swapped):
            write_as_owner(chosen, b"NEW EXPORT")

        self.assertFalse(os.path.lexists(other), "the swap did not happen")
        self.assertEqual(private.read_bytes(), b"private")
        self.assertEqual(real.read_bytes(), b"NEW EXPORT")

    @unittest.skipUnless(NAMES_OWNERS, "a folder others may rename in exists only with owners")
    def test_without_a_descriptor_a_link_is_followed_only_where_no_other_may_rename(self):
        real = self._file(self.home / "real.pdf", b"previous")
        for mode, followed in ((0o755, True), (0o775, False), (0o777, False), (0o1777, True)):
            with self.subTest(mode=oct(mode)), patch.object(documents, "_O_PATH", None):
                chosen = self._link(self._folder(f"f{mode:o}", mode) / "Buch.pdf", str(real))
                real.write_bytes(b"previous")
                if followed:
                    write_as_owner(chosen, b"NEW EXPORT")
                else:
                    with self.assertRaises(PermissionError):
                        write_as_owner(chosen, b"NEW EXPORT")
                self.assertEqual(real.read_bytes(), b"NEW EXPORT" if followed else b"previous")

    @unittest.skipUnless(NAMES_OWNERS, "a folder others may rename in exists only with owners")
    def test_without_a_descriptor_the_links_folder_is_opened_for_search_only(self):
        """Following a link by path needs no right to read its folder; so must the export."""
        real = self._file(self.home / "real.pdf", b"previous")
        chosen = self._link(self._folder("Export") / "Buch.pdf", str(real))

        with (
            patch.object(documents, "_O_PATH", None),
            patch.object(documents, "search_flag", wraps=no_follow.search_flag) as asked,
        ):
            write_as_owner(chosen, b"NEW EXPORT")

        asked.assert_called_once_with("O_SEARCH")
        self.assertEqual(real.read_bytes(), b"NEW EXPORT")

    @unittest.skipUnless(NAMES_OWNERS, "a folder others may rename in exists only with owners")
    def test_without_a_descriptor_a_folder_swapped_before_the_reading_changes_nothing(self):
        """The swap one level up: whoever may rename the link's folder exchanges it between
        the check and the reading for one with another link."""
        real = self._file(self.home / "real.pdf", b"previous")
        private = self._file(self.home / "private.key", b"private", 0o600)
        export = self._folder("Export")
        theirs = self._folder("theirs")
        chosen = self._link(export / "Buch.pdf", str(real))
        self._link(theirs / "Buch.pdf", str(private))
        read = os.readlink

        def swapped(*args, **kwargs):
            if theirs.exists():
                os.rename(export, self.base / "aside")
                os.rename(theirs, export)
            return read(*args, **kwargs)

        with (
            patch.object(documents, "_O_PATH", None),
            patch.object(documents.os, "readlink", swapped),
        ):
            write_as_owner(chosen, b"NEW EXPORT")

        self.assertFalse(theirs.exists(), "the swap did not happen")
        self.assertEqual(private.read_bytes(), b"private")
        self.assertEqual(real.read_bytes(), b"NEW EXPORT")

    @unittest.skipUnless(hasattr(os, "setxattr"), "this system sets no ACL through Python")
    def test_a_file_with_an_acl_keeps_the_owners_bits_only(self):
        # u::rw-, u:OTHER:rw-, g::---, m::rw-, o::--- : stat shows 0660.
        nobody = 0xFFFFFFFF
        entries = (
            (0x01, 6, nobody),
            (0x02, 6, OTHER),
            (0x04, 0, nobody),
            (0x10, 6, nobody),
            (0x20, 0, nobody),
        )
        acl = struct.pack("<I", 2) + b"".join(struct.pack("<HHI", *entry) for entry in entries)
        target = self._file(self.home / "Buch.pdf", b"previous", 0o600)
        try:
            getattr(os, "setxattr")(target, "system.posix_acl_access", acl)  # noqa: B009
        except OSError as error:
            self.skipTest(f"this file system takes no ACL: {error}")
        self.assertEqual(stat.S_IMODE(target.stat().st_mode), 0o660, "the mask did not show")

        write_as_owner(target, b"NEW EXPORT")

        self.assertEqual(target.read_bytes(), b"NEW EXPORT")
        self.assertEqual(stat.S_IMODE(target.stat().st_mode), 0o600)

    @unittest.skipUnless(IS_ROOT, NEEDS_ROOT)
    def test_without_a_descriptor_another_accounts_sticky_folder_is_not_trusted(self):
        real = self._file(self.home / "real.pdf", b"previous")
        folder = self._folder("theirs", 0o1777, OTHER, OTHER_GROUP)
        chosen = self._link(folder / "Buch.pdf", str(real))

        with patch.object(documents, "_O_PATH", None), self.assertRaises(PermissionError):
            write_as_owner(chosen, b"NEW EXPORT")
        self.assertEqual(real.read_bytes(), b"previous")

    def test_where_the_system_names_no_owner_no_link_is_followed(self):
        real = self._file(self.home / "real.pdf", b"previous")
        chosen = self._link(self.home / "Buch.pdf", str(real))

        with (
            patch.object(documents, "_this_account", return_value=None),
            self.assertRaises(PermissionError),
        ):
            write_atomically(chosen, b"NEW EXPORT")
        self.assertEqual(real.read_bytes(), b"previous")

    @unittest.skipIf(NAMES_OWNERS, "where the system names owners, own links are followed")
    def test_without_owners_no_link_is_followed(self):
        real = self._folder("real")
        self._file(real / "Buch.pdf", b"previous")
        chosen = self._link(self.home / "Buch.pdf", str(real / "Buch.pdf"))

        self.assertRefusedBeforeATemporaryFile(self._export(chosen))
        self.assertEqual((real / "Buch.pdf").read_bytes(), b"previous")
        self.assertTrue(chosen.is_symlink())

    @unittest.skipUnless(IS_ROOT, NEEDS_ROOT)
    def test_another_accounts_link_is_refused(self):
        shared = self._folder("shared", 0o777, uid=0, gid=0)
        self._file(self.home / "private.key", b"the author's own file", 0o600)
        chosen = self._link(shared / "Buch.pdf", str(self.home / "private.key"), uid=OTHER)

        self.assertRefusedBeforeATemporaryFile(self._export(chosen))
        self.assertEqual((self.home / "private.key").read_bytes(), b"the author's own file")
        self.assertEqual(stat.S_IMODE((self.home / "private.key").stat().st_mode), 0o600)
        self.assertEqual(os.readlink(chosen), str(self.home / "private.key"))
        self.assertEqual(self._listing(shared), ["Buch.pdf"])

    @unittest.skipUnless(IS_ROOT, NEEDS_ROOT)
    def test_an_own_link_to_another_accounts_link_is_refused(self):
        shared = self._folder("shared", 0o777, uid=0, gid=0)
        self._file(self.home / "private.key", b"the author's own file", 0o600)
        self._link(shared / "planted", str(self.home / "private.key"), uid=OTHER)
        chosen = self._link(self.home / "Buch.pdf", str(shared / "planted"))

        self.assertRefusedBeforeATemporaryFile(self._export(chosen))
        self.assertEqual((self.home / "private.key").read_bytes(), b"the author's own file")
        self.assertTrue(chosen.is_symlink())

    @unittest.skipUnless(NAMES_OWNERS, "links are followed only where the system names owners")
    def test_a_link_that_points_nowhere_is_refused_and_nothing_is_created(self):
        real = self._folder("real")
        chosen = self._link(self.home / "Buch.pdf", str(real / "missing.pdf"))

        self.assertRefusedBeforeATemporaryFile(self._export(chosen))
        self.assertEqual(self._listing(real), [])
        self.assertEqual(os.readlink(chosen), str(real / "missing.pdf"))

    def test_a_link_to_a_folder_is_refused_and_both_stay(self):
        target = self._folder("folder-old")
        self._file(target / "inside.txt", b"kept")
        chosen = self._link(self.home / "Buch.pdf", str(target))

        self.assertRefusedBeforeATemporaryFile(self._export(chosen))
        self.assertTrue(chosen.is_symlink())
        self.assertEqual(self._listing(target), ["inside.txt"])

    def test_a_link_loop_is_a_write_failure_not_an_internal_error(self):
        first = self._link(self.home / "a.pdf", "b.pdf")
        self._link(self.home / "b.pdf", "a.pdf")
        lonely = self._link(self.home / "self.pdf", "self.pdf")

        for chosen in (first, lonely):
            with self.subTest(chosen=chosen.name):
                self.assertRefusedBeforeATemporaryFile(self._export(chosen))
        self.assertEqual(self._listing(self.home), ["a.pdf", "b.pdf", "self.pdf"])

    # -- D-755 (b): what the author may not write

    def test_a_read_only_file_is_refused_before_a_temporary_file_exists(self):
        for mode in (0o444, 0o400, 0o000):
            with self.subTest(mode=oct(mode)):
                target = self._file(self.home / f"Buch-{mode:o}.pdf", b"protected", mode)

                self.assertRefusedBeforeATemporaryFile(self._export(target))
                target.chmod(0o600)
                self.assertEqual(target.read_bytes(), b"protected")
        self.assertFalse([name for name in self._listing(self.home) if name.startswith(".qt-")])

    @unittest.skipUnless(IS_ROOT, NEEDS_ROOT)
    def test_another_accounts_file_is_refused_in_a_folder_the_author_may_write(self):
        shared = self._folder("shared", 0o777, uid=0, gid=0)
        target = self._file(shared / "Buch.pdf", b"theirs", 0o644, OTHER, OTHER_GROUP)

        self.assertRefusedBeforeATemporaryFile(self._export(target))
        self.assertEqual(target.read_bytes(), b"theirs")
        self.assertEqual((target.stat().st_uid, target.stat().st_gid), (OTHER, OTHER_GROUP))
        self.assertEqual(self._listing(shared), ["Buch.pdf"])

    def test_a_fifo_is_refused_without_waiting_for_a_reader(self):
        mkfifo = getattr(os, "mkfifo", None)
        if mkfifo is None:
            self.skipTest("this system has no FIFO")
        fifo = self.home / "Buch.pdf"
        mkfifo(fifo)
        self._own(fifo)

        self.assertRefusedBeforeATemporaryFile(self._export(fifo))
        self.assertTrue(stat.S_ISFIFO(os.lstat(fifo).st_mode))

    def test_a_folder_at_the_chosen_path_is_refused(self):
        target = self._folder("home/Buch.pdf")

        self.assertRefusedBeforeATemporaryFile(self._export(target))
        self.assertTrue(target.is_dir())

    # -- D-755 (c): access, never wider, set on the descriptor

    @unittest.skipUnless(IS_ROOT, NEEDS_ROOT)
    def test_the_group_is_kept_where_the_author_belongs_to_it(self):
        target = self._file(self.home / "Buch.pdf", b"for the team", 0o660, gid=TEAM)

        self.assertEqual(self._export(target)["outcome"], "saved")
        self.assertEqual(target.read_bytes(), b"NEW EXPORT")
        self.assertEqual((target.stat().st_gid, stat.S_IMODE(target.stat().st_mode)), (TEAM, 0o660))

    @unittest.skipUnless(IS_ROOT, NEEDS_ROOT)
    def test_the_group_bits_are_dropped_where_the_group_cannot_be_kept(self):
        # Others get no more than the old group had: its members are others afterwards.
        for before, after in ((0o664, 0o604), (0o604, 0o600), (0o606, 0o600)):
            with self.subTest(mode=oct(before)):
                target = self._file(self.home / "Buch.pdf", b"for strangers", before, gid=STRANGERS)

                self.assertEqual(self._export(target)["outcome"], "saved")
                self.assertEqual(target.read_bytes(), b"NEW EXPORT")
                self.assertEqual(
                    (target.stat().st_gid, stat.S_IMODE(target.stat().st_mode)),
                    (AUTHOR_GROUP, after),
                )

    @unittest.skipUnless(IS_ROOT, NEEDS_ROOT)
    def test_a_setgid_folder_keeps_the_group_by_itself(self):
        folder = self._folder("team", 0o2775, gid=TEAM)
        target = self._file(folder / "Buch.pdf", b"for the team", 0o660, gid=TEAM)

        self.assertEqual(self._export(target)["outcome"], "saved")
        self.assertEqual((target.stat().st_gid, stat.S_IMODE(target.stat().st_mode)), (TEAM, 0o660))

    @unittest.skipUnless(hasattr(os, "fchmod"), "this system sets no mode on a descriptor")
    def test_setuid_setgid_and_sticky_are_not_carried_over(self):
        # In this process: as root the kernel keeps setuid on a write, so the mask has to.
        target = self._file(self.home / "Buch.pdf", b"previous", 0o755)
        target.chmod(0o6755)

        write_atomically(target, b"export")

        self.assertEqual(stat.S_IMODE(target.stat().st_mode), 0o755)

    @unittest.skipUnless(hasattr(os, "fchmod"), "this system sets no mode on a descriptor")
    def test_no_mode_is_ever_set_by_path(self):
        target = self._file(self.home / "Buch.pdf", b"previous", 0o640)
        refuse = AssertionError("a mode set by path follows a link put there meanwhile")

        with (
            patch("os.chmod", side_effect=refuse),
            patch("os.lchmod", side_effect=refuse, create=True),
        ):
            write_atomically(target, b"export")

        self.assertEqual(target.read_bytes(), b"export")
        self.assertEqual(stat.S_IMODE(target.stat().st_mode), 0o640)

    @unittest.skipUnless(NAMES_OWNERS, "a swap needs links and permission bits")
    def test_a_temporary_file_swapped_for_a_link_widens_no_file(self):
        """Another account that may write in the folder renames the fresh temporary file away
        and puts a link to the author's private file in its place (F-294s2-1). Played here in
        one process, at the moment the descriptor is wrapped."""
        secret = self._file(self.base / "private.key", b"the author's private file", 0o600)
        shared = self._folder("shared", 0o777)
        target = self._file(shared / "Buch.pdf", b"planted", 0o666)
        real_fdopen = os.fdopen

        def swapping_fdopen(handle, *args, **kwargs):
            for name in os.listdir(shared):
                if name.startswith(".qt-"):
                    os.rename(shared / name, shared / "moved-away")
                    os.symlink(secret, shared / name)
            return real_fdopen(handle, *args, **kwargs)

        with patch("os.fdopen", swapping_fdopen):
            write_atomically(target, b"export")

        self.assertEqual(stat.S_IMODE(secret.stat().st_mode), 0o600)
        self.assertEqual(secret.read_bytes(), b"the author's private file")

    # -- D-755 (d): a folder that allows no new file

    def test_a_folder_that_allows_no_new_file_gets_the_in_place_write(self):
        folder = self._folder("closed")
        target = self._file(folder / "Buch.pdf", b"previous")
        folder.chmod(0o555)

        answer = self._export(target)

        self.assertEqual(answer["outcome"], "saved")
        self.assertEqual(target.read_bytes(), b"NEW EXPORT")
        self.assertEqual(self._listing(folder), ["Buch.pdf"])

    @unittest.skipUnless(NAMES_OWNERS, "a folder without write bits closes only where owners exist")
    def test_a_new_file_in_such_a_folder_still_fails(self):
        folder = self._folder("closed", 0o555)

        self.assertEqual(self._export(folder / "Buch.pdf")["outcome"], "write_failed")
        self.assertEqual(self._listing(folder), [])

    @unittest.skipUnless(IS_ROOT, NEEDS_ROOT)
    def test_a_sticky_folder_gets_the_in_place_write_of_a_file_the_author_may_write(self):
        """The sticky bit refuses renaming over another account's file, but the plain write
        could write into it. Linux's fs.protected_regular may refuse that write as well; the
        export then answers as the plain write does, on a twin file."""
        shared = self._folder("sticky", 0o1777, uid=0, gid=0)
        twin = self._file(shared / "twin.pdf", b"theirs, open to all", 0o666, OTHER, OTHER_GROUP)
        target = self._file(shared / "Buch.pdf", b"theirs, open to all", 0o666, OTHER, OTHER_GROUP)
        before = self._export(twin, writer="old")["outcome"]

        answer = self._export(target)

        self.assertEqual(answer["outcome"], before)
        self.assertIn(b"NEW EXPORT" if before == "saved" else b"theirs", target.read_bytes())
        self.assertEqual(target.read_bytes(), twin.read_bytes())
        self.assertEqual(target.stat().st_uid, OTHER)
        self.assertEqual(self._listing(shared), ["Buch.pdf", "twin.pdf"])

    def test_a_refused_rename_over_a_writable_file_gets_the_in_place_write(self):
        """A double: Windows refuses the rename over a file another program holds without
        delete sharing, and Linux the rename over another account's file in a sticky folder;
        the first cannot happen here, the second only where fs.protected_regular lets the
        plain write through (the test above)."""
        target = self._file(self.home / "Buch.pdf", b"a longer previous export")
        refused = PermissionError(errno.EACCES, "Access is denied")

        with patch("os.replace", side_effect=refused):
            write_atomically(target, b"export")

        self.assertEqual(target.read_bytes(), b"export")
        self.assertEqual(self._listing(self.home), ["Buch.pdf"])

    @unittest.skipUnless(hasattr(os, "O_NOFOLLOW"), "this system opens through links")
    def test_the_in_place_write_follows_no_link_put_there_meanwhile(self):
        other = self._file(self.home / "other.pdf", b"another file")
        target = self._file(self.home / "Buch.pdf", b"previous")

        def refused(source, destination):
            os.unlink(destination)
            os.symlink(other, destination)
            raise PermissionError(errno.EACCES, "Access is denied")

        with patch("os.replace", side_effect=refused), self.assertRaises(OSError):
            write_atomically(target, b"export")
        self.assertEqual(other.read_bytes(), b"another file")

    @unittest.skipUnless(hasattr(os, "mkfifo"), "this system has no FIFO")
    def test_the_in_place_write_takes_a_regular_file_only(self):
        target = self._file(self.home / "Buch.pdf", b"previous")
        readers: list[int] = []
        # Looked up when called: Windows has neither.
        mkfifo, nonblocking = getattr(os, "mkfifo"), getattr(os, "O_NONBLOCK")  # noqa: B009

        def refused(source, destination):
            os.unlink(destination)
            mkfifo(destination)
            # With a reader the open succeeds, so the check behind it is what refuses.
            readers.append(os.open(destination, os.O_RDONLY | nonblocking))
            raise PermissionError(errno.EACCES, "Access is denied")

        with patch("os.replace", side_effect=refused), self.assertRaises(IsADirectoryError):
            write_atomically(target, b"export")
        self.assertEqual(os.read(readers[0], 64), b"")
        os.close(readers[0])

    # -- the steps that make it atomic and durable (D-755 (e), F-294s1-5, F-294s3-1/-2/-4)

    def test_the_steps_run_beside_the_file_in_the_order_that_makes_them_durable(self):
        target = self._file(self.home / "Buch.pdf", b"previous")
        events: list[str] = []
        created: list[tuple[str, int, int]] = []
        real_open, real_fsync, real_replace = os.open, os.fsync, os.replace

        def recording_open(path, flags, mode=0o777, *args, **kwargs):
            if os.path.basename(path).startswith(".qt-"):
                created.append((os.fspath(path), flags, mode))
            return real_open(path, flags, mode, *args, **kwargs)

        def recording_fsync(handle):
            status = os.fstat(handle)
            if stat.S_ISDIR(status.st_mode):
                same = os.path.samestat(status, os.stat(self.home))
                events.append("fsync-folder" if same else "fsync-other-folder")
            else:
                events.append("fsync-file")
            real_fsync(handle)

        def recording_replace(source, destination):
            events.append("replace")
            self.assertEqual(Path(source).parent, target.parent)
            real_replace(source, destination)

        with (
            patch("os.open", recording_open),
            patch("os.fsync", recording_fsync),
            patch("os.replace", recording_replace),
        ):
            write_atomically(target, b"export")

        self.assertEqual(target.read_bytes(), b"export")
        [(path, flags, mode)] = created
        self.assertEqual(Path(path).parent, target.parent)
        self.assertTrue(flags & os.O_EXCL and flags & os.O_CREAT)
        self.assertEqual(mode, 0o600)
        expected = ["fsync-file", "replace", "fsync-folder"]
        try:
            os.close(os.open(self.home, os.O_RDONLY))
        except OSError:
            expected = ["fsync-file", "replace"]  # Windows opens no folder for fsync
        self.assertEqual(events, expected)

    def test_a_taken_temporary_name_fails_and_leaves_the_other_file_alone(self):
        target = self._file(self.home / "Buch.pdf", b"previous")
        taken = self._file(self.home / ".qt-0000000000000000", b"someone else's")

        with patch("secrets.token_hex", return_value="0000000000000000"):
            with self.assertRaises(FileExistsError):
                write_atomically(target, b"export")

        self.assertEqual(taken.read_bytes(), b"someone else's")
        self.assertEqual(target.read_bytes(), b"previous")

    def test_the_descriptor_is_closed_when_it_cannot_be_wrapped(self):
        target = self._file(self.home / "Buch.pdf", b"previous")
        handles: list[int] = []
        real_open = os.open

        def recording_open(path, *args, **kwargs):
            handle = real_open(path, *args, **kwargs)
            if os.path.basename(path).startswith(".qt-"):
                handles.append(handle)
            return handle

        with (
            patch("os.open", recording_open),
            patch("os.fdopen", side_effect=MemoryError),
            self.assertRaises(MemoryError),
        ):
            write_atomically(target, b"export")

        [handle] = handles
        with self.assertRaises(OSError) as closed:
            os.fstat(handle)
        self.assertEqual(closed.exception.errno, errno.EBADF)
        self.assertEqual(self._listing(self.home), ["Buch.pdf"])
        self.assertEqual(target.read_bytes(), b"previous")

    def test_the_in_place_write_leaves_nothing_of_a_longer_file(self):
        # The in-place write of a closed folder truncates only after it knows the file.
        folder = self._folder("closed")
        target = self._file(folder / "Buch.pdf", b"a much longer previous export " * 8)
        folder.chmod(0o555)

        self.assertEqual(self._export(target, b"short")["outcome"], "saved")
        self.assertEqual(target.read_bytes(), b"short")


if __name__ == "__main__":
    unittest.main()
