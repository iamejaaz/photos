from contextlib import nullcontext
from types import SimpleNamespace
from unittest import TestCase
from unittest.mock import MagicMock, patch

from photos import drive
from photos.api import google, vault
from photos.utils import library, takeout


class TestImportVault(TestCase):
    def setUp(self):
        self.user = "fixture@example.com"
        self.frappe = MagicMock()
        for module in (google, vault, library, takeout):
            self.enterContext(patch.object(module, "frappe", self.frappe))
        self.frappe.db.exists.return_value = False
        self.frappe.db.get_value.return_value = self.user
        self.http = self.enterContext(patch.object(google, "requests"))
        self.http.get.return_value.__enter__.return_value.iter_content.return_value = [b"fixture"]
        self.token = self.enterContext(patch.object(google, "_access_token", return_value="fixture"))
        item = {"id": "picture", "mediaFile": {"baseUrl": "https://example.invalid"}}
        self.enterContext(patch.object(google, "_picked_items", return_value=[item]))
        self.enterContext(patch.object(google, "_taken", return_value=None))
        self.enterContext(patch.object(drive, "library_folder", return_value="library"))
        self.store = self.enterContext(patch.object(drive, "store", return_value="photo"))
        self.extract = self.enterContext(patch.object(library, "extract"))

    def test_google_enrolled_in_queue(self):
        self.frappe.db.exists.return_value = True
        google.run_import("session", self.user)
        self.token.assert_not_called()
        self.store.assert_not_called()
        self.extract.assert_not_called()
        self.assertTrue(self.frappe.publish_realtime.call_args.args[1]["finished"])

    def test_google_enrolled_during_download(self):
        google.run_import("session", self.user)
        self.http.get.assert_called_once()
        self.store.assert_not_called()
        self.extract.assert_not_called()
        self.assertEqual(self.frappe.publish_realtime.call_args.args[1]["failed"], 1)
        self.assert_locked()

    def assert_locked(self):
        self.assertEqual(
            [(call.args[0], call.args[1], call.kwargs.get("for_update"))
             for call in self.frappe.db.get_value.call_args_list],
            [("User", self.user, True), ("Photo Vault", {"user": self.user}, True)],
        )

    def test_google_unprotected(self):
        self.frappe.db.get_value.side_effect = [self.user, None]
        google.run_import("session", self.user)
        self.store.assert_called_once()
        self.extract.assert_called_once_with("photo")
        self.assertEqual(self.frappe.publish_realtime.call_args.args[1]["imported"], 1)
        self.assert_locked()

    def test_takeout_enrolled_in_queue(self):
        self.frappe.db.exists.return_value = True
        doc = self.frappe.get_doc.return_value
        doc.owner, doc.files, doc.total, doc.options = self.user, "[]", 0, "{}"
        export = SimpleNamespace(items=[], albums=[])
        with patch.object(takeout, "_opened", return_value=nullcontext(export)) as opened:
            for doc.status, worker in (("Reading", takeout.read_export), ("Importing", takeout.run_import)):
                worker("job")
                opened.assert_not_called()
                self.assertEqual(doc.update.call_args.args[0]["status"], "Failed")

    def test_takeout_enrolled_during_import(self):
        doc = self.frappe.get_doc.return_value
        doc.owner, doc.files, doc.total, doc.options, doc.status = self.user, "[]", 0, "{}", "Importing"
        entry = SimpleNamespace(name="test.jpg", read=lambda: b"fixture")
        item = dict(entries=[entry], details={}, source="fixture", taken=None, archived=False, albums=[])
        export = SimpleNamespace(items=[item])
        with (
            patch.object(takeout, "_opened", return_value=nullcontext(export)),
            patch.object(takeout, "_existing", return_value={}),
            patch.object(drive, "trash") as trash,
        ):
            takeout.run_import("job")
        self.assert_locked()
        self.store.assert_not_called()
        self.extract.assert_not_called()
        trash.assert_not_called()
        self.assertEqual(doc.update.call_args.args[0]["status"], "Failed")

    def test_queued_edit_rechecks_before_storage(self):
        with self.assertRaises(vault.PlaintextBlocked):
            library.add_file(None, self.user, None)
        self.assert_locked()
        self.store.assert_not_called()
        self.extract.assert_not_called()

    def test_album_contribution_rechecks_both_accounts(self):
        album_owner = "owner@example.com"
        self.frappe.db.get_value.side_effect = [self.user, None, album_owner, album_owner]
        with self.assertRaises(vault.PlaintextBlocked):
            library.store_file(None, self.user, album_owner=album_owner)
        self.assertEqual(self.frappe.db.get_value.call_args.args[1], {"user": album_owner})
        self.store.assert_not_called()

    def test_enrollment_locks_same_owner(self):
        self.frappe.db.db_type = "postgres"
        with (
            patch.object(vault, "_user", return_value=self.user),
            patch.object(vault, "_valid", return_value=True),
            patch.object(vault, "status", return_value={"user": self.user, "envelope": None}),
        ):
            vault.create("fixture", self.user)
        self.frappe.db.get_value.assert_called_once_with("User", self.user, "name", for_update=True)
        self.frappe.db.sql.assert_called_once_with(
            'UPDATE "tabUser" SET modified = modified WHERE name = %s', (self.user,)
        )
        self.frappe.get_doc.return_value.insert.assert_called_once()
