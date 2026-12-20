from types import SimpleNamespace
from unittest.mock import patch

import frappe
from frappe.tests import IntegrationTestCase
from suite.drive._core.nodes import create_empty_file
from suite.drive.framework import principals_for
from suite.tests.utils import ensure_user

from photos import drive
from photos.api import hidden, photos, vault


class TestEncryptedLibrary(IntegrationTestCase):
    def setUp(self):
        super().setUp()
        self.owner = f"fixture-{frappe.generate_hash(length=12).lower()}@example.com"
        ensure_user(self.owner)
        self.addCleanup(frappe.set_user, frappe.session.user)
        frappe.set_user(self.owner)
        self.folder = drive.library_folder()
        self.title = "a" * 64 + ".penc"
        self.file = self.node(self.title, "application/octet-stream")

    def node(self, title, mime):
        name = create_empty_file(principals_for(self.owner), self.folder, title)
        frappe.db.set_value(drive.NODE, name, "mime", mime)
        return name

    def test_encrypted_only_counts_and_cover(self):
        self.assertFalse(photos.has_media())
        self.assertEqual(photos.folders(), [])
        self.assertTrue(photos.has_media(encrypted=1))
        (folder,) = photos.folders(encrypted=1)
        self.assertEqual(folder["name"], self.folder)
        self.assertEqual(folder["count"], 1)
        self.assertEqual(folder["cover"], self.file)
        self.assertEqual(folder["encrypted_title"], self.title)
        self.assertEqual(photos.library_media(self.owner), [])

    def test_local_search_includes_archived_media_without_sending_text(self):
        legacy = self.node("archived.jpg", "image/jpeg")
        photos.set_archived([self.file, legacy])
        self.assertEqual(photos.timeline(encrypted=1)["rows"], [])
        rows = photos.timeline(encrypted=1, local_search=1)["rows"]
        self.assertEqual({row.name for row in rows}, {self.file, legacy})
        self.assertEqual([row.name for row in photos.timeline(local_search=1)["rows"]], [legacy])

    def test_queued_trash_keeps_authorized_scope_after_session_change(self):
        later = self.node("b" * 64 + ".penc", "application/octet-stream")
        hidden.set_hidden([self.file])
        drive.trash([self.file])
        with (
            patch.object(hidden, "_unlocked", return_value=True),
            patch.object(photos, "EMPTY_TRASH_INLINE", 0),
            patch.object(frappe, "enqueue") as enqueue,
        ):
            self.assertTrue(photos.empty_trash(encrypted=1)["queued"])
        args = enqueue.call_args.kwargs
        drive.trash([later])
        frappe.set_user(self.owner)
        self.assertFalse(hidden._unlocked())
        count = photos.delete_trashed(
            args["names"], args["user"], args["encrypted"], args.get("include_hidden", False)
        )
        self.assertEqual(count, 1)
        self.assertFalse(frappe.db.exists(drive.NODE, self.file))
        self.assertEqual(photos._trash_names(1), [later])

    def test_empty_trash_respects_scope_and_counts(self):
        document = self.node("notes.pdf", "application/pdf")
        drive.trash([self.file, document])
        self.assertEqual(photos.empty_trash()["count"], 0)
        self.assertEqual(photos.trash(encrypted=1)["rows"][0].name, self.file)
        self.assertEqual(photos.empty_trash(encrypted=1)["count"], 1)
        self.assertFalse(frappe.db.exists(drive.NODE, self.file))
        self.assertTrue(frappe.db.exists(drive.NODE, document))

    def test_queued_recheck_preserves_restored_hidden_and_new_items(self):
        later = self.node("b" * 64 + ".penc", "application/octet-stream")
        private = self.node("c" * 64 + ".penc", "application/octet-stream")
        hidden.set_hidden([private])
        drive.trash([self.file, private])
        with patch.object(photos, "EMPTY_TRASH_INLINE", 0), patch.object(frappe, "enqueue") as enqueue:
            self.assertTrue(photos.empty_trash(encrypted=1)["queued"])
        args = enqueue.call_args.kwargs
        self.assertEqual(args["names"], [self.file])
        self.assertEqual(args["encrypted"], 1)
        drive.restore([self.file])
        drive.trash([later])
        self.assertEqual(photos.delete_trashed(args["names"], self.owner, args["encrypted"]), 0)
        self.assertEqual(frappe.db.get_value(drive.NODE, self.file, "state"), "Active")
        self.assertEqual(photos._trash_names(1), [later])
        self.assertTrue(frappe.db.exists(drive.NODE, private))

    def test_failed_purge_does_not_claim_success(self):
        drive.trash([self.file])
        with patch.object(drive, "purge_trashed", return_value={"ok": [], "failed": [self.file]}):
            result = photos.empty_trash(encrypted=1)
        self.assertEqual(result, {"count": 0, "remaining": 1, "queued": False})
        self.assertEqual(photos._trash_names(1), [self.file])

    def test_drive_guard_scopes_uploads_to_enrolled_media(self):
        def create(filename, mime, **options):
            fields = {"filename": filename, "mime": mime, "parent_node": self.folder, **options}
            request = SimpleNamespace(method="POST", path="/api/suite/drive/uploads")
            previous = getattr(frappe.local, "request", None)
            try:
                frappe.local.request = request
                with patch.object(frappe, "form_dict", fields):
                    vault.guard_upload()
            finally:
                frappe.local.request = previous

        create("notes.pdf", "application/pdf")
        create("trip.jpg", "image/jpeg")
        with self.assertRaises(frappe.PermissionError):
            create(self.title, "application/octet-stream")
        frappe.get_doc({"doctype": "Photo Vault", "user": self.owner, "envelope": "{}"}).insert(ignore_permissions=True)
        create("notes.pdf", "application/pdf")
        create(self.title, "application/octet-stream")
        for filename, mime in (
            ("trip.jpg", "application/octet-stream"),
            ("trip", "video/mp4"),
            ("bad.penc", "application/octet-stream"),
        ):
            with self.assertRaises(frappe.PermissionError):
                create(filename, mime)
        with self.assertRaises(frappe.PermissionError):
            create(self.title, "application/octet-stream", replaces=self.file)
