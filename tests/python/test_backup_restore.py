"""Restoring a world from the backup endpoint, against the reference server.

The case that matters is a machine that has never seen the world: no local
history, no blobs, and no per-world endpoint setting to read. Everything has to
come from QUILTOR_BACKUP_URL and the endpoint itself.
"""

import os
import sqlite3
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

import _isolation  # noqa: F401

from quiltor.application.backups import BackupAuthorization
from quiltor.infrastructure.backup import SnapshotStore, remote
from quiltor.infrastructure.backup.adapters import HttpRemoteBackupGateway
from tests.python.fake_issuer import FakeIssuer
from tests.python.module_loader import load_module_from_path

REFERENCE_SERVER = Path(__file__).resolve().parents[2] / "services" / "backup-server" / "server.py"
# ACCOUNT is the token's subject, which the endpoint reads off the token rather
# than taking from the request -- see services/backup-server/server.py::_account.
TOKEN, ACCOUNT = "test-token", "tester"


def _load_reference_server(root: Path, issuer_url: str):
    os.environ["QUILTOR_BACKUP_ROOT"] = str(root)
    module = load_module_from_path("quiltor_backup_reference_restore", REFERENCE_SERVER)
    module.ROOT = root
    module.ISSUER = issuer_url
    module.CLIENT_ID = "quiltor-backup"
    module.CLIENT_SECRET = "shhh"
    module.PUBLIC_URL = "https://backup.example.test"
    module.ALLOW_INSECURE_LOOPBACK = True
    module._discovery.clear()
    module._tokens.clear()
    return module


class RestoreTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        # As in production: SQLitePaths.from_data_directory calls .resolve() before the
        # data directory reaches anywhere -- a resolved path has, by definition, no linked
        # component left. Without .resolve() the test hands the backup contract something
        # the application never hands it, and trips on macOS over /var/folders, where /var
        # is a symlink to /private/var.
        self.root = Path(self.temp.name).resolve()
        self.issuer = FakeIssuer().start()
        self.issuer.issue(TOKEN, sub=ACCOUNT)
        self.reference = _load_reference_server(self.root / "served", self.issuer.url)
        self.httpd = self.reference.Server(("127.0.0.1", 0), self.reference.Handler)
        self.thread = threading.Thread(
            target=self.httpd.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True
        )
        self.thread.start()
        self.endpoint = f"http://127.0.0.1:{self.httpd.server_address[1]}"
        self.authorization = BackupAuthorization(self.endpoint, TOKEN)
        self._env = patch.dict(
            os.environ, {"QUILTOR_BACKUP_TOKEN": TOKEN, "QUILTOR_BACKUP_URL": self.endpoint}
        )
        self._env.start()

    def tearDown(self):
        self._env.stop()
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=5)
        self.issuer.stop()
        self.temp.cleanup()

    def _machine(self, name: str):
        """An independent machine: its own history store and world files."""
        home = self.root / name
        capabilities = MagicMock()
        capabilities.is_available.return_value = True
        store = SnapshotStore(
            home / "history",
            HttpRemoteBackupGateway(self.endpoint, capabilities),
        )
        return store, home

    def _world(self, store, home, world_id="world-a", title="Der Sturm"):
        database = home / "worlds" / f"{world_id}.sqlite3"
        database.parent.mkdir(parents=True, exist_ok=True)
        manuscripts, profiles = home / "manuscripts" / world_id, home / "profiles" / world_id
        manuscripts.mkdir(parents=True, exist_ok=True)
        profiles.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(database)
        conn.execute("CREATE TABLE IF NOT EXISTS note(text TEXT)")
        conn.commit()
        conn.close()
        return store.context(world_id, "", database, manuscripts, profiles, title=title)

    def _seed_and_upload(self):
        """Machine A writes a world and backs it up."""
        store, home = self._machine("machine-a")
        ctx = self._world(store, home)
        (ctx.manuscripts / "01 - Kapitel.md").write_text(
            "Der Sturm kam schnell.\n", encoding="utf-8"
        )
        conn = sqlite3.connect(ctx.database)
        conn.execute("INSERT INTO note VALUES('original')")
        conn.commit()
        conn.close()
        result = store.commit(ctx, "Erster Stand", push=True, authorization=self.authorization)
        self.assertTrue(result["ok"], result.get("grund"))
        return store, ctx

    # ------------------------------------------------------------- discovery

    def test_endpoint_lists_worlds_with_their_titles(self):
        """A fresh install has only hex ids to go on unless the manifest carries
        the title, which would make the restore picker unusable."""
        self._seed_and_upload()
        found = remote.worlds(self.endpoint, self.authorization)
        self.assertEqual(len(found), 1)
        self.assertEqual(found[0]["id"], "world-a")
        self.assertEqual(found[0]["title"], "Der Sturm")
        self.assertEqual(found[0]["snapshots"], 1)

    def test_a_world_never_backed_up_is_not_listed(self):
        store, home = self._machine("machine-a")
        ctx = self._world(store, home)
        (ctx.manuscripts / "01 - Kapitel.md").write_text("nur lokal\n", encoding="utf-8")
        store.commit(ctx, "lokal", push=False)
        self.assertEqual(remote.worlds(self.endpoint, self.authorization), [])

    def test_a_world_without_its_own_endpoint_falls_back_to_the_account_one(self):
        store, home = self._machine("machine-a")
        ctx = self._world(store, home)  # created with endpoint_url=""
        self.assertEqual(ctx.endpoint_url, self.endpoint)

    # --------------------------------------------------------------- restore

    def test_restoring_onto_a_machine_that_has_never_seen_the_world(self):
        self._seed_and_upload()

        store_b, home_b = self._machine("machine-b")
        ctx_b = self._world(store_b, home_b)
        self.assertEqual(store_b.entries(ctx_b), [], "machine B starts with no history")

        entry = remote.snapshots(ctx_b, self.authorization)[-1]
        store_b.restore(
            ctx_b,
            entry,
            fetch=lambda digest: remote.fetch_blob(ctx_b, digest, self.authorization),
        )

        conn = sqlite3.connect(ctx_b.database)
        self.assertEqual(conn.execute("SELECT text FROM note").fetchone()[0], "original")
        conn.close()

    def test_a_restored_world_carries_the_snapshot_in_its_local_history(self):
        _, _ctx_a = self._seed_and_upload()
        store_b, home_b = self._machine("machine-b")
        ctx_b = self._world(store_b, home_b)
        entry = remote.snapshots(ctx_b, self.authorization)[-1]
        store_b.restore(
            ctx_b,
            entry,
            fetch=lambda digest: remote.fetch_blob(ctx_b, digest, self.authorization),
        )

        history = store_b.history(ctx_b)
        self.assertEqual(len(history), 1)
        self.assertEqual(history[0]["subject"], "Erster Stand")

    def test_restoring_twice_does_not_duplicate_the_history_entry(self):
        self._seed_and_upload()
        store_b, home_b = self._machine("machine-b")
        ctx_b = self._world(store_b, home_b)
        entry = remote.snapshots(ctx_b, self.authorization)[-1]
        for _ in range(2):
            store_b.restore(
                ctx_b,
                entry,
                fetch=lambda digest: remote.fetch_blob(ctx_b, digest, self.authorization),
            )
        self.assertEqual(len(store_b.history(ctx_b)), 1)

    def test_the_store_leaves_the_mirror_folders_to_whoever_writes_them(self):
        """The database alone is the world. The mirrors are written from it afterwards
        (T-436), so nothing of the author's in those folders is swapped away here."""
        self._seed_and_upload()
        store_b, home_b = self._machine("machine-b")
        ctx_b = self._world(store_b, home_b)
        own = ctx_b.manuscripts / "eigene.md"
        own.write_text("von Hand\n", encoding="utf-8")

        entry = remote.snapshots(ctx_b, self.authorization)[-1]
        store_b.restore(
            ctx_b,
            entry,
            fetch=lambda digest: remote.fetch_blob(ctx_b, digest, self.authorization),
        )
        self.assertEqual(own.read_text(encoding="utf-8"), "von Hand\n")

    def test_restore_clears_a_stale_write_ahead_log(self):
        """A leftover -wal would be replayed on top of the database we just wrote,
        silently reviving the state we were replacing."""
        self._seed_and_upload()
        store_b, home_b = self._machine("machine-b")
        ctx_b = self._world(store_b, home_b)
        wal = Path(f"{ctx_b.database}-wal")
        wal.write_bytes(b"stale")

        entry = remote.snapshots(ctx_b, self.authorization)[-1]
        store_b.restore(
            ctx_b,
            entry,
            fetch=lambda digest: remote.fetch_blob(ctx_b, digest, self.authorization),
        )
        self.assertFalse(wal.exists())

    def test_nothing_is_overwritten_when_a_blob_cannot_be_fetched(self):
        """A restore that dies halfway would otherwise leave the world as a mix of
        two states, which is worse than either one."""
        self._seed_and_upload()
        store_b, home_b = self._machine("machine-b")
        ctx_b = self._world(store_b, home_b)
        (ctx_b.manuscripts / "01 - Kapitel.md").write_text("unangetastet\n", encoding="utf-8")

        entry = remote.snapshots(ctx_b, self.authorization)[-1]
        with self.assertRaises(ValueError):
            store_b.restore(
                ctx_b,
                entry,
                fetch=lambda digest: (_ for _ in ()).throw(RuntimeError("network died")),
            )
        self.assertEqual(
            (ctx_b.manuscripts / "01 - Kapitel.md").read_text(encoding="utf-8"), "unangetastet\n"
        )

    def test_local_rollback_needs_no_endpoint_at_all(self):
        """restore() defaults to local blobs, so going back to an earlier snapshot
        on the same machine never touches the network."""
        store, home = self._machine("machine-a")
        ctx = self._world(store, home)

        def note(text):
            conn = sqlite3.connect(ctx.database)
            conn.execute("DELETE FROM note")
            conn.execute("INSERT INTO note VALUES(?)", (text,))
            conn.commit()
            conn.close()

        note("alt")
        store.commit(ctx, "alt", push=False)
        first = store.entries(ctx)[-1]
        note("neu")
        store.commit(ctx, "neu", push=False)

        store.restore(ctx, first)
        conn = sqlite3.connect(ctx.database)
        self.assertEqual(conn.execute("SELECT text FROM note").fetchall(), [("alt",)])
        conn.close()


if __name__ == "__main__":
    unittest.main()
